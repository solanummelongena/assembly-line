Plan how to build what `spec.md` describes.

Read the code the change touches before deciding anything.

Write:

- **Approach**: the design in a paragraph, and why this one over the obvious alternative.
- **Steps**: an ordered list of changes, each naming the files involved.
- **Tests**: which tests to add or change, tied to the numbered acceptance criteria.
- **Risks**: what could break, and how the tests would show it.

End the plan with the same steps as a fenced block, exactly in this form, so each step can be
handed to the right model. Use `role: mechanical` for a careful but routine edit (a rename, a
config change, tests that follow an existing pattern) and `role: implementer` for anything that
needs design thought. Each step must make sense on its own to someone who has read the spec
and the plan, and tests belong in the step that adds the behaviour they cover.

Steps are done in order, each after the one before it. Where a step does not need the one
before it, say what it does need with `after:`, a list of the numbers of the earlier steps it
builds on (`after: []` for none). Steps whose needs are met can then be done at the same
time, each in its own copy of the project. Only mark steps this way when they change
different files; two steps that edit the same file must stay one after the other.

```steps
- title: Short name of the first step
  role: implementer
  detail: What to change and in which files.
- title: Short name of the second step, which does not need the first
  role: mechanical
  after: []
  detail: What to change and in which files.
- title: Short name of the third step, which needs both
  role: implementer
  after: [1, 2]
  detail: What to change and in which files.
```
