# Declarations the generator tests compile against

The `.d.ts` files of `@mattermost/types` 11.9.0 (MIT, https://www.npmjs.com/package/@mattermost/types) that the generated page objects import, with the files they import in turn. They are copied rather than installed because that package's peer dependency allows only TypeScript 4 and 5 while this repository builds with 6. `test/generate.test.ts` maps `@mattermost/types/*` to this directory.
