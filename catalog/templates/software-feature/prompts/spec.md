Turn the request into a short spec that someone else could build from and a reviewer could check against.

Read enough of the project to ground it: how similar things are done, what the change touches.

Write these sections:

- **Goal**: what changes for the user, in two or three sentences.
- **Scope**: what is in, and what is explicitly out.
- **Acceptance criteria**: a numbered list. Each one must be checkable: a behaviour, a command and its expected result, or a state of the code. No criterion like "works well".
- **Open questions**: anything you had to assume. State the assumption you made so the work can proceed.

Do not design the implementation here; that is the next station.
