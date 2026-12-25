- **Changed:** (breaking) the classes of task have no model's name: `--needs standard` was `opus`, and `--needs light` was
  `sonnet`. Schema 56 renames them on the tasks. They are tags of the families of models, and a workspace can add its
  own, such as `ui-review`.
- **Added:** `workspace set --models JSON|default` says which families of models there are, their provider, what each does
  and what is reserved for it, so that the placement rules, the pick and the recommendations fit any provider's models.
  `placement models` prints the list in force; the usual one gives the same answers as before. See `docs/placement.md`.
