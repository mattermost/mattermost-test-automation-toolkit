# @mattermost/test-surface

The test surface turns an application's `data-testid` declarations into typed Playwright page objects. This package
holds the pieces a project can use on their own:

- `@mattermost/test-surface/grammar`: the test id grammar `scope.name[:key][--role]`, as functions.
- `@mattermost/test-surface/verbs`: the verbs and matchers the generated drivers expose.
- `@mattermost/test-surface/lint`: ESLint rules for specs (`test-surface/e2e-*`).
- `@mattermost/test-surface/lint/webapp`: ESLint rules for the application's test id declarations
  (`test-surface/testid-*`).

The scanner and the page object generator arrive in the following releases of this package.
