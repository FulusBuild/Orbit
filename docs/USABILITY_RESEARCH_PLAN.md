# ORBIT first-use usability research plan

**Status: preparation only. No participant sessions have been conducted.**

## Purpose

Find out whether a person who has never used ORBIT or a knowledge-management app can understand the product, save useful information, review AI suggestions, find something later, export it and control deletion without being coached through the interface.

The study is intended to discover problems, not to prove that the current design is good. Observe what participants do before explaining features.

## Participants and session format

Run an initial round with 5–8 people who have not worked on ORBIT and are not familiar with its implementation. Include people who mainly use Android phones, people who mainly use desktop browsers, and people with different levels of confidence using digital tools. Include a participant who uses assistive technology when recruitment allows.

Run 25–35 minute moderated sessions. Start with a mobile session on a common Android viewport (approximately 360 × 800 CSS pixels); include desktop sessions as a comparison. Use a quiet setting and ask participants to think aloud. The moderator should not explain what a button does before the participant has had a chance to interpret it.

## Test environment and participant safety

Use an isolated staging environment and disposable test accounts. Do not ask participants to upload real conversations, private documents, passwords, health information or financial records. Supply fictional sample notes and files.

Until a hosted AI provider is selected and its processing terms are approved, use the deterministic test provider for extraction tasks. Make the provider disclosure visible in the test environment and explain that study participation consent is separate from the product's AI-processing consent. Never route participant content to an unapproved hosted provider.

Do not use production accounts or production data. Do not record passwords, email addresses, source text or other identifying content. Audio/video recording is optional and requires separate permission. Store notes under participant codes, not names. Delete temporary accounts and test content after the session and verify cleanup.

## Task sequence

Give participants one task at a time. Do not demonstrate the workflow first.

1. **Save a thought.** Ask the participant to keep a short fictional note that they may need later. Observe whether they understand manual memory creation and can find the saved item.
2. **Bring information in.** Provide a short fictional passage or conversation file. Ask them to bring it into ORBIT. Observe whether they understand the provider disclosure, what text is sent for automatic organisation, and why explicit consent is requested.
3. **Review a suggestion.** After the test provider returns a candidate, ask the participant what they think ORBIT has done and what they would do next. Observe whether they understand a suggestion is not yet a confirmed memory.
4. **Check its source.** Ask them to find the original passage supporting the suggestion. Observe whether the source link and preview make sense and whether the dialog can be closed with touch, keyboard and assistive technology.
5. **Find information again.** Ask them to search for the original note and the confirmed suggestion. Observe query wording, empty results, recovery from a misspelled query and the distinction between matching results and total saved memories.
6. **Take information away.** Ask them to create a JSON or Markdown export and download it. Ask what the export contains and whether an unconfirmed suggestion should be included.
7. **Remove information.** With a disposable account, ask them to delete the imported source and then explain what they expect to happen to memories that had another supporting source. In a separate final account, show the account-deletion control and ask them to describe its consequences before they submit it. Do not pressure a participant to complete an irreversible action.

## What to observe

For each task, record whether it was completed independently, completed after a neutral prompt, completed only after direct help, or not completed. Record approximate time, backtracking, misinterpreted labels, unexpected results and the participant's own explanation of what happened.

Pay particular attention to these questions:

- Can a new user distinguish information they wrote from an AI suggestion?
- Do they understand that AI suggestions need their confirmation before becoming saved memories?
- Do they understand that, when enabled and consented to, relevant passages are sent to a hosted provider and that ORBIT is not end-to-end encrypted?
- Can they find and inspect the original source without technical knowledge?
- Do they understand what source deletion and account deletion do, including background file cleanup?
- Do they understand that older backups may retain deleted copies until the backup-retention and restore-reconciliation policy is implemented?
- Can they recover from a search with no matches or from a temporarily slow connection?

Test at normal mobile size and with increased browser text size. Include keyboard-only navigation for desktop sessions and TalkBack or VoiceOver checks where available. Use network throttling in staging to observe whether loading, error and retry messages remain understandable. Do not claim offline support; the study should assess how clearly ORBIT behaves when the network is slow or unavailable.

## Provisional acceptance criteria

Treat these as decision thresholds for the first round, not as evidence already achieved:

- At least 4 of 5 participants can save a manual memory, find it and edit it without direct help.
- At least 4 of 5 can explain that an AI suggestion remains a candidate until they confirm it.
- At least 4 of 5 can describe what is sent to the hosted provider after consent and can identify that ORBIT is not end-to-end encrypted.
- At least 4 of 5 can inspect a source passage and complete a confirmed-only export without direct help.
- No participant leaves with the mistaken belief that deleting an item immediately removes all copies from older backups.
- No unresolved critical privacy, deletion, account-access or data-loss issue remains.

A participant who completes a task only after direct help does not count as an independent completion. Any severe privacy misunderstanding or inability to control/delete data blocks beta until corrected and retested.

## Findings and follow-up

After each round, produce an anonymized findings record with: task, observed behavior, impact, severity, evidence, proposed change, and a regression test where applicable. Use four severity levels:

- **Critical:** privacy, authorization, data-loss or deletion misunderstanding that could cause harm.
- **High:** prevents a core task or leads to a materially wrong outcome.
- **Medium:** causes repeated confusion, substantial delay or avoidable help requests.
- **Low:** visual polish or wording improvement that does not block the task.

Fix the highest-severity issues first, rerun the affected automated checks, then test the changed flow with new participants. Keep the API-level acceptance test as a technical regression; it does not replace these human sessions.
