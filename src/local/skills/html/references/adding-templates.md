# Adding more templates

Run the commands in the `html` skill's own folder of a soma-work checkout.

V1 ships 8 templates. To add more from the html-anything catalog (75 total):

1. `mkdir templates/skills/<new-name>/`
2. `curl -fsSL https://raw.githubusercontent.com/nexu-io/html-anything/main/src/lib/templates/skills/<new-name>/SKILL.md -o templates/skills/<new-name>/SKILL.md`
3. Append an entry to `templates/index.json` with `name`, `surface`,
   `description`, `picks_when`, `spec`, and (if non-default canvas)
   `viewport`.
4. Update the classifier table in Step 2 of [`../SKILL.md`](../SKILL.md).
5. Update `LICENSES/NOTICE.md`'s vendored-templates list.
6. Update the RED test's `REQUIRED_TEMPLATES` whitelist
   ([`__tests__/html-skill.test.ts`](../__tests__/html-skill.test.ts)).
