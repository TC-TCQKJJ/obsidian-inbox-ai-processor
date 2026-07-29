# Changelog

All notable changes to this project are documented here.

## 0.6.1 - 2026-07-29

- Retry AI triage when an inbox note is modified after its initial creation.
- Support capture tools that create a placeholder first and write the completed
  transcript later.
- Keep the existing `ai_processed` guard so later edits do not repeat a
  completed model call.

## 0.6.0 - 2026-07-16

- Initial public release of structured AI inbox triage, confirmation-based
  filing, and experience-card generation.
