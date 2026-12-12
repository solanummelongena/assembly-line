Write the text for the commit and the pull request that will carry this work.

Use `delivery.md`, `build-notes.md` and `spec.md`. Follow the project's conventions for commit
messages and pull requests if it has any (look at `git log` and for a pull request template).

Format, exactly:

- Line 1: the title, under 70 characters, saying what the change does.
- Line 2: empty.
- From line 3: the description. What changed and why, how it was verified (the check command
  and the review result), and anything a reviewer should look at first. Plain Markdown.

The same text becomes the commit message, so do not open with a heading and do not mention
this process or the tools that ran it. Output only the text.
