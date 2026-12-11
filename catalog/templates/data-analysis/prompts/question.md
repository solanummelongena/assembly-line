Turn the request into an analysis plan that can be checked.

Look at the data that is available in the project before you commit to a method.

Write `analysis-plan.md` with:

- **Question**: restated precisely, including the population and time period.
- **Metrics**: each one defined exactly (numerator, denominator, units, filters).
- **Data**: which sources, and known problems with them.
- **Method**: the steps, in order.
- **Checks**: a numbered list of what must hold for the result to be trusted (for example "row counts reconcile with the source", "result is stable when outliers are excluded"). The reviewer will check these.
- **Assumptions**: anything you had to assume.
