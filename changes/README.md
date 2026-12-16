# Changes since the last release

One file per task, named after it: `T123.md`, or `T123-short-words.md` for a second pull request. In it, the
changelog's entries as they will stand there:

```md
- **Added:** what a user of sassato can do now, with the command (T123).
```

`**Added:**`, `**Changed:**`, `**Fixed:**` or `**Removed:**`; a long entry may go on, indented, on the next line.
Do not edit the unreleased section of `CHANGELOG.md`: `npm run lint` refuses that. At a release `npm run changelog`
moves every entry there and removes the files.
