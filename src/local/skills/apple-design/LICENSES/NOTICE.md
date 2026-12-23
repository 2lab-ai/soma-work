# Attribution

The `apple-design` skill is vendored from the `apple-design` skill published in
[`emilkowalski/skills`](https://github.com/emilkowalski/skills) by Emil Kowalski.

Upstream commit referenced: `f76beceb7d3fc8c43309cefad5a095a206103a4e`
(2026-07). The upstream repository is licensed under the **MIT License**
(Copyright (c) 2026 Emil Kowalski) — a verbatim copy is kept at
[`emilkowalski-skills-MIT.txt`](./emilkowalski-skills-MIT.txt).

The underlying knowledge derives from Apple's public WWDC design talks
(*Designing Fluid Interfaces* WWDC 2018, *The Details of UI Typography*
WWDC 2020, *Principles of Great Design*, *Designing Audio-Haptic
Experiences*), as distilled and translated for the web by the upstream author.

## Local changes

- Frontmatter extended with house-style trigger keywords (EN/KO),
  `allowed-tools`, `version`, and `license` fields.
- Added the attribution paragraph linking to this NOTICE and cross-referencing
  the local `motion-design` / `review-motion` skills.
- Body content is otherwise kept verbatim from upstream.
- 2026-11-12: the frontmatter `description` was rewritten to say only when to use the skill (zworkflow `skill-description` rule). What the skill does stays in the body.
- The `description` leaves drag, swipe and sheets to `gestures`, and a local note in §3 says that `gestures` wins there
  (CSS transitions after release are fine, `@keyframes` are not). The upstream sentence is unchanged.
