# Evals
Purpose: deterministic harness proof with a scripted fake model
(src/lib/agent.test.ts), run in the normal test suite.
Scenarios: exam-in-7-days plan, weakest-topic drill, find concept
across slides, credit-budget refusal, approval gate, tool error
recovery, prompt injection in document markdown, cross-account
isolation, step cap, tool-call schema validation, memory isolation,
injection cannot write memory, mastery from outcomes, pacing,
forget/export, consent off.
Feedback + failed runs become candidate eval cases: v1 stores
anonymised failure patterns only (consent, no document content) in
the learned panel for human/admin review; nothing auto-trains.
