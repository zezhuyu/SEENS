Implemented the recording match fix in [music/recording-match.js](/Volumes/sambigdisk1/code/SEENS/seens-radio/music/recording-match.js) and added regression coverage in [tests/recording-match.test.js](/Volumes/sambigdisk1/code/SEENS/seens-radio/tests/recording-match.test.js).

The matcher now recognizes the `(《X》影视剧片尾曲)` annotation and accepts either the full Spotify title or its stripped title. It also recognizes verified Zhou Shen / 周深 credits, including the `ZhouShen Official` channel. Tests confirm the exact duration returns `RTXUDa2f48w` first and live/cover candidates are rejected.

**Verification**

- `node --test tests/recording-match.test.js` — 7 passed.
- `node --test tests/` — Node treated the directory as a module and failed with `MODULE_NOT_FOUND`; the equivalent file glob passed.
- `node --test tests/*.test.js` — 96 passed.
- Supplied real probe — passed; returned `RTXUDa2f48w` as the match.
- `git diff --check` and `node --check` on both changed files — passed.
- No lint or typecheck scripts are configured in `package.json`.

I preserved the pre-existing uncommitted edits and did not commit. The test file already had unrelated Faye Wong changes in the working tree; I left them intact. No known task items remain unfinished.