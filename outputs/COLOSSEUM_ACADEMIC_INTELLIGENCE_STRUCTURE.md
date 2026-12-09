# Colosseum Academic Intelligence: implementation and data flow

Updated: 9 December 2026

## Page structure

```mermaid
flowchart TD
  A[Authenticated dashboard request] --> B[Server page: src/app/page.tsx]
  B --> C[Supabase: shared groups, tasks, activity, sessions, verified CGPA]
  B --> D[DashboardOverview client component]
  D --> E[Browser local workspace]
  E --> F[Personal courses, tasks, study sets, academic results]
  D --> G[Dashboard metrics and quick actions]
  H[/academic route/] --> I[WorkspaceSection]
  I --> J[AcademicIntelligence component]
  J --> K[academic.ts calculations]
  J --> L[localStorage: colosseum.local-workspace.v1]
  J --> Q[GET/POST/DELETE /api/academic-records]
  Q --> R[Supabase academic tables under user RLS]
  J --> M[POST /api/academic-extract]
  M --> N[Authenticated Supabase session check]
  M --> O[CSV/text parser or Gemini extraction]
  O --> P[Editable review table]
  P -->|student confirms| L
```

## Main files

- `src/components/dashboard-overview.tsx` is the client dashboard. It combines server-provided Supabase metrics with the browser-local workspace after hydration. It keeps shared study groups separate from older groups stored on one device, so local group IDs do not link to unavailable shared rooms.
- `src/components/academic-intelligence.tsx` owns the Academic Intelligence tabs: Overview, My results, Performance, Predictions, Improvement plan, and Settings.
- `src/lib/academic.ts` contains grade-scale definitions, repeat handling, term summaries, GPA calculations, feasibility checks, scenario projections, and evidence-based study suggestions.
- `src/lib/local-workspace.ts` reads and writes the `colosseum.local-workspace.v1` browser record. Academic settings and results are included there.
- `src/app/api/academic-extract/route.ts` requires a valid Supabase session, checks same-origin requests, limits file and pasted-text size, parses structured CSV/text without Gemini where possible, and calls Gemini server-side for supported document extraction.
- `src/app/api/academic-records/route.ts` provides signed-in GET/POST/DELETE operations. It scopes every query by the authenticated user, and the existing RLS policies provide a second ownership boundary.

## Result workflow

1. A student can enter a result manually, or select one transcript file (PDF, PNG, JPEG, WebP, CSV, or TXT; up to 15 MB) or paste transcript text.
2. Selecting **Extract rows** sends the selected content to Google Gemini through the Colosseum server when OCR is needed. Structured CSV/text can be parsed without the Gemini key. The transcript file is not uploaded to the student's Colosseum storage bucket.
3. Extracted rows remain in the page until the student edits, removes, or confirms them. The server does not save extracted grades automatically.
4. Confirmed/manual results are stored in this browser first. The signed-in student can explicitly choose **Save browser results to account** to upsert them into private Supabase academic tables. The student can remove saved account results from the same list. Account-backed records then load on other signed-in devices.
5. Account sync requires applying `supabase/migrations/0011_academic_account_access.sql` in the Supabase SQL editor. It adds a stable client ID and course status, and grants authenticated database access while retaining the existing per-user RLS policies. The migration does not copy or delete any browser-local records.

The interface describes a transcript row as reviewed only after the student checks it. That does not mean the school verified it. The dashboard labels the separately queried Supabase CGPA as verified and local calculations as estimates. Student-entered account records are not school-verified; the account sync does not change that status.

## Calculation rules

- GPA is total quality points divided by included credits. A course's quality points equal its credits multiplied by its grade points.
- Available scales are 4.0, 4.3, 5.0, percentage (100 point), and custom maximums.
- Withdrawn and incomplete courses are excluded. Repeated attempts use the chosen latest-attempt, highest-attempt, or all-attempts policy.
- Trend direction compares the two most recent terms with graded results; changes under 0.10 points are treated as steady. One term is not enough to claim a trend.
- Scenario outputs are hypothetical and use the same credit-weighted formula. They do not include institution-specific repeats, resits, or other rules beyond the student's selected assumptions.
- Suggestions show the course/result evidence they use. The student can add a suggestion to the browser-local planner.

These calculations are estimates. Students should check the grading scale and repeat rules against their institution's official guidance.

## Responsive layout

Academic cards change from four columns to two and then one; charts stack at tablet widths; data tables scroll within their own container on narrow screens; the tabs can scroll horizontally on phones. The dashboard quick actions become a horizontal strip on mobile. The production build and lint were checked, but a browser viewport was not available for screenshot-based visual QA in this session.

## Remaining structural work

- Persist grading settings, goals, and recommendation/task history to account tables; course results now have an opt-in account sync.
- Add per-user Gemini usage limits and server-side usage tracking before broad access to transcript extraction.
- Add automated browser checks for empty state, extraction review, multiple terms, predictions, declining trends, and responsive widths.
- Move other browser-local learning tools to account-backed storage through an explicit migration path; do not silently copy or discard student data.
