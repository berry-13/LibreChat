# Conversation playground

Put **Playground mode** in the conversation header’s **More options** menu as a checkable item. The proposed administrator setting `interface.playground` defaults to false. When enabled, each conversation still opens in normal chat. Switching on the mode affects only the current user’s view of that conversation. Switching conversations or reloading exits the mode.

| State | Desktop | Mobile |
| --- | --- | --- |
| Mode on | [Insert points and persistent bar](./add-messages-desktop.png) | [Insert points and persistent bar](./add-messages-mobile.png) |
| Editing | [Role and content editor](./add-messages-desktop-editor.png) | [Role and content editor](./add-messages-mobile-editor.png) |
| After exit | [Saved turn and restored composer](./add-messages-desktop-exit.png) | [Saved turn and restored composer](./add-messages-mobile-exit.png) |

**Entering and exiting.** Show an insertion button after each turn on the visible branch, including the last turn. Keep a persistent Playground mode bar directly above the composer. Pause the composer and Send while the mode is on and retain any composer draft. Exit playground in the bar or uncheck the header item to hide insertion controls and resume normal sending. Saved turns stay in history. Exiting never sends the draft. If an insertion has unsaved changes, offer Keep editing or Discard and exit before leaving.

**Inserting.** Open one inline editor at the chosen gap. Choose User or Assistant and enter text. Show how many direct replies will move, including replies on other branches. Cancel returns focus to the gap. Save focuses the new turn. Mark inserted turns “Manually added,” including assistant turns. In playground mode their author can correct the role and text without running a model. Ordinary Edit acts on an existing turn and can regenerate a response. Insertion creates a separate turn with its own ID. Reuse DropdownPopup with Ariakit for the header, Alert and Button for the persistent bar, Radio and TextareaAutosize for the inline editor, and OGDialog for discarding a draft. Follow EditMessage’s keyboard and validation patterns.

**History and guards.** Reverse #19194’s child promotion under the conversation lease. Make the new turn a child of the selected turn and reparent all former direct children to it. Preserve regeneration order, deeper edges and the selected continuation by ID. At a leaf this appends a turn. The first release starts empty chats with the normal composer and preserves the existing root. Use an idempotency key and check the history revision before writing. A concurrent change prompts refresh and retry. Enforce eligibility server-side. Assistants conversations have no playground. For Agents, exclude checkpoint or suspended-action history and insertion points covered by compaction. Disable entry during an active send and recheck on save. Future Agent requests may read inserted plain text on the selected path. Insertion cannot fabricate tool results, approvals or provider state.

**Sharing and cost.** Existing shared links keep their original visible turns and order. Crossing an inserted turn during traversal never publishes its content to those links. Including it requires explicit sharing again. Saving creates no model call, usage transaction or cost. Preserve historical usage and count inserted text in the context of subsequent real requests.
