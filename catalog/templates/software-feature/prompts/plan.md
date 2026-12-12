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

```steps
- title: Short name of the first step
  role: implementer
  detail: What to change and in which files.
- title: Short name of the second step
  role: mechanical
  detail: What to change and in which files.
```
