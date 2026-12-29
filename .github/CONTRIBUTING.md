# Contributing

Thanks for helping out. Scratchpad is a small project I run for my own group, so the process is light.

## Branches

- **`dev`** is where work happens. Branch off `dev` and open your pull request into `dev`. `dev` is protected, so changes arrive by pull request.
- **`main`** is releases only. Don't open pull requests into `main` and don't push to it. When `dev` is ready to ship, I open a pull request from `dev` into `main`.

Merging a pull request deletes its branch automatically.

## Builds and releases

- Every push to `dev` runs the tests and replaces the `dev-build` prerelease.
- Merging `dev` into `main` runs the tests and publishes the next stable release, tagged `vX.Y.Z`.
- `main` should only ever get changes that have been tested on `dev`.

## Versions

You don't need to touch the version number. Each release from `main` takes the latest stable release and adds one to the patch number (0.3.0 becomes 0.3.1).

For a bigger jump, set `version` in `module.json` higher than the latest stable release (for example `0.4.0`), and that release uses it.

## Releasing

1. Check the tests pass on `dev`.
2. Test the changes in Foundry v13 and v14.
3. Open a pull request from `dev` into `main`.
4. Merge the pull request. The Release workflow publishes the new version.
5. Check the new release on GitHub.

## Before you open a pull request

1. Run the tests:

   ```
   node --test tests/*.mjs
   ```

2. Try your change in Foundry. Scratchpad supports v13 and v14, so check both if your change touches anything Foundry-specific (scenes, drawings, the canvas, dialogs).
3. If it involves other players (live strokes, private drawings, layers, card ownership), test with a second user logged in.
4. Keep the pull request to one change and say what you tested.

## Using AI

Scratchpad follows the [Foundry VTT AI Policy](https://foundryvtt.com/article/ai-policy). I use AI coding tools on this project, and you can too, within the same rules:

- **Code:** AI help is fine, but you must be able to understand, explain, change, and maintain every line you submit. Pasting in large blocks of generated code you don't understand ("vibe coding") isn't allowed.
- **Text people see:** UI strings in `lang/`, notifications, and the package description must be written by a person. AI can proofread or format them, not write them.
- **Art and audio:** no AI-generated images, icons, textures, or sound.

I may ask you to walk me through a change before merging it.
