---
"create-avalanche-app": patch
---

`yarn create avalanche-app` and the apps it creates now work with Yarn 1, 3 and 4.

- With Yarn 3 and newer the wizard stopped before its first question with "@inkjs/ui tried to access react, but it isn't declared in its dependencies". That library is now part of the CLI's own code, and the CLI installs five packages fewer.
- With Yarn 3 and newer an app was installed without a `node_modules` folder, and Turbopack then stopped with "Could not find the Next.js package". An app made for Yarn now gets a `.yarnrc.yml` that asks for the folder. Its first install also works in CI and in a folder inside another project, unless a `package.json` above the app names another package manager in its `packageManager` field.
- Yarn 1 refused packages behind the social login SDK that ask for Node.js 24.22 or newer, although the app runs on Node.js 22. An app made for Yarn now gets a `.yarnrc` that turns this check off.

To repair an app created with 0.5.0 or older, add a `.yarnrc.yml` with the line `nodeLinker: node-modules` (Yarn 3 or newer) or a `.yarnrc` with the line `ignore-engines true` (Yarn 1), and run `yarn install` again.

`@avakit/mcp` is released with it, because the server pins the scaffolder it ships.
