# Conversation playground acceptance contract

* Load the default-off gate through interfaceSchema, startup interface config and configMiddleware. Verify absent, false, true, and forged requests.
* Exercise plain user turns, assistant text, multiple regenerated children, root, leaf, other owner, expired or deleted parent, blank and imported conversations. Keep the selected continuation by ID and preserve historical usage.
* Cover expired revisions, duplicate insertion requests, interrupted operations and adjacent writes. Verify all branches and existing target and whole-conversation shares keep their former public edges and visible content. Explicit publication can expose new text.
* Exercise protected actor checkpoints, suspended jobs, covered and uncovered compaction, subagent threads, active send and Assistants endpoints in the server and client.
* Use header More options, the inline gap editor, persistent Alert and Exit with draft preservation. Check every submission entry point, including keyboard, during mode. Cover dirty exit, editing manually added turns, navigation and refresh, error/refetch and local draft rollback.
* Capture keyboard, touch, RTL, reduced motion and fast reversals in short and long histories. Keep focus and the reader’s viewport anchored through enter, edit, cancel, save and exit.
