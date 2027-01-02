import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentPanel } from "../components/agent-panel";
import { AgentApprovalCard } from "../components/agent-approval-card";
import { EddyGuideCard } from "../components/eddy-guide-card";
import type { AgentProposal } from "./agent";
import { GUIDE_STEPS, SECTION_GUIDES } from "./eddy-guide";

/**
 * Rendered a11y tests (Stage 5): the panel, approval card and
 * guide card are server-rendered with the existing React infra
 * (no new dependency) and checked for roles, labels, focus hooks,
 * disabled states and live regions in the actual markup. Tap
 * targets, overflow guards and token contrast are pinned against
 * the CSS the rendered classes use (contrast ratios themselves
 * stay pinned by eddy-ui.test.ts). Physical-device / assistive-
 * tech proof remains a live check, not claimed here.
 */

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const agentCss = read("src/app/agent.css");
const guideCss = read("src/app/eddy-guide.css");
const noop = () => undefined;

const proposal: AgentProposal = {
  id: "p1", kind: "create-tasks",
  label: "Add 1 revision task for Databases.",
  costAssistant: 0, costDocument: 0, ownerId: "user-1",
  issuedAt: "2027-01-01T00:00:00.000Z",
  expiresAt: "2027-01-01T00:15:00.000Z",
  approvalHash: "a".repeat(64), provenance: "after-materials",
  tasks: [{ title: "Revise normalisation", course: "Databases", dueAt: "2027-01-03T09:00:00.000Z" }],
};
const nowMs = Date.parse("2027-01-01T00:05:00.000Z");
const card = (over: Partial<Parameters<typeof AgentApprovalCard>[0]> = {}) =>
  renderToStaticMarkup(
    <AgentApprovalCard proposal={proposal} expired={false} revoked={false}
      busy={false} online nowMs={nowMs} onApprove={noop} onDecline={noop}
      {...over} />);

test("rendered panel: labels, live status, groups, consent toggle", () => {
  const html = renderToStaticMarkup(
    <AgentPanel online programme={null} onCreditsChanged={noop} />);
  assert.match(html, /aria-label="Ask Eddy"/);
  assert.match(html, /data-eddy-state="idle"/);
  assert.match(html, /agent-state-pill is-idle">Ready</);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /role="group" aria-label="Starters"/);
  assert.match(html, /aria-label="Exam preparation"/);
  // Composer label is wired to the textarea id.
  const labelFor = html.match(/<label class="agent-composer-label" for="([^"]+)"/)?.[1];
  assert.ok(labelFor, "composer label present");
  assert.ok(html.includes(`id="${labelFor}"`), "composer textarea id matches label");
  // Budget stepper group is labelled by its visible label.
  const budgetLabel = html.match(/id="(agent-budget-label-[^"]+)"/)?.[1];
  assert.ok(budgetLabel && html.includes(`aria-labelledby="${budgetLabel}"`));
  assert.match(html, /aria-label="Lower budget"/);
  assert.match(html, /aria-label="Raise budget"/);
  assert.match(html, /aria-label="Budget in assistant credits"/);
  assert.match(html, /aria-label="Ask Eddy"/);
  // Consent is a real checkbox inside its label, with visible state.
  assert.match(html, /<input type="checkbox"[^>]*\/>/);
  assert.match(html, /Let Eddy learn my patterns — self-learning off/);
  assert.match(html, /aria-expanded="false"/);
  // Every button is type=button (no accidental form submit).
  for (const button of html.matchAll(/<button([^>]*)>/g)) {
    assert.match(button[1], /type="button"/, button[0]);
  }
  // Decorative orb hidden from AT.
  assert.match(html, /eddy-orb[^>]*aria-hidden="true"/);
});

test("rendered approval card: live, expired, revoked, offline, decided", () => {
  const live = card();
  assert.match(live, /agent-approval is-awaiting-approval/);
  assert.match(live, /Awaiting your approval — nothing has run yet/);
  // Brief section 7 order: what / why / change / cost / decline.
  const sections = ["What Eddy wants to do", "Why Eddy is proposing it",
    "What it will change", "Exact cost", "If you decline"];
  let at = -1;
  for (const heading of sections) {
    const next = live.indexOf(heading);
    assert.ok(next > at, `approval section order: ${heading}`);
    at = next;
  }
  assert.match(live, /No credits — approving costs 0 assistant credits and 0 document credits/);
  assert.match(live, /Declining costs nothing, nothing runs and nothing changes/);
  assert.match(live, /role="group" aria-label="Approval needed: Add revision tasks/);
  assert.match(live, /aria-label="All 1 tasks that will be created"/);
  assert.match(live, /Approve exact action/);
  assert.match(live, /Decline/);
  assert.match(live, /expires in 10 minutes/);
  assert.match(live, /proposed this after reading your materials/);
  assert.doesNotMatch(live, /disabled=""/);

  const expired = card({ expired: true });
  assert.match(expired, /role="status">This approval expired/);
  assert.doesNotMatch(expired, /Approve exact action/);

  const revoked = card({ revoked: true });
  assert.match(revoked, /role="status">\s*Eddy is turned off right now, so this proposal was revoked/);
  assert.doesNotMatch(revoked, /Approve exact action/);
  assert.doesNotMatch(revoked, />Decline</);

  const offline = card({ online: false });
  assert.match(offline, /class="agent-approve" disabled=""/);
  assert.match(offline, /approving needs a connection/);
  assert.doesNotMatch(offline, /class="agent-decline" disabled=""/);

  const busy = card({ busy: true });
  assert.match(busy, /agent-approval is-working/);
  assert.match(busy, /aria-busy="true"/);
  assert.match(busy, /Working — you approved this exact action/);
  assert.match(busy, /Working…/);
  assert.match(busy, /class="agent-decline" disabled=""/);

  const decided = card({ decided: "Done — 1 task added.", outcome: "done" });
  assert.match(decided, /agent-approval is-done/);
  assert.match(decided, /Completed — this exact action ran/);
  assert.match(decided, /agent-decided" role="status"/);
  assert.match(decided, /Done — 1 task added\./);

  const declined = card({
    decided: "Declined — nothing ran and nothing was charged for this.",
    outcome: "declined",
  });
  assert.match(declined, /agent-approval is-declined/);
  assert.match(declined, /Declined — nothing ran/);
  assert.doesNotMatch(declined, /Completed/);
});

test("rendered guide card: every main + section step", () => {
  const guides: { label: string | null; steps: readonly typeof GUIDE_STEPS[number][] }[] = [
    { label: null, steps: GUIDE_STEPS },
    ...Object.values(SECTION_GUIDES).map((g) => ({ label: g.label, steps: g.steps })),
  ];
  let rendered = 0;
  for (const guide of guides) {
    guide.steps.forEach((step, index) => {
      const html = renderToStaticMarkup(
        <EddyGuideCard current={step} step={index}
          totalSteps={guide.steps.length} sectionLabel={guide.label}
          onClose={noop} onSkip={noop} onBack={noop} onNext={noop}
          onFinish={noop} />);
      rendered += 1;
      assert.match(html, /role="dialog" aria-modal="true"/, step.id);
      assert.match(html, /aria-labelledby="eddy-guide-title"/, step.id);
      assert.match(html, /aria-describedby="eddy-guide-body"/, step.id);
      assert.ok(html.includes(`id="eddy-guide-title" tabindex="-1" data-autofocus`),
        `${step.id}: title is the autofocus target`);
      assert.ok(html.includes(step.title), `${step.id}: title rendered`);
      assert.match(html, /id="eddy-guide-body"[^>]*aria-live="polite"/, step.id);
      assert.match(html, /aria-label="Close the tour"/, step.id);
      assert.match(html, /Skip tour/, step.id);
      assert.match(html,
        new RegExp(`role="progressbar" aria-valuemin="1" aria-valuemax="${guide.steps.length}" aria-valuenow="${index + 1}"`),
        step.id);
      // Visual scene is decorative; copy carries the meaning.
      assert.match(html, /eddy-guide-visual"[^>]*aria-hidden="true"/, step.id);
      if (index === 0) assert.match(html, /button-secondary" disabled=""/, step.id);
      if (index === guide.steps.length - 1) {
        assert.match(html, guide.label ? /Got it/ : /Start studying/, step.id);
      } else {
        assert.match(html, />Next /, step.id);
      }
    });
  }
  assert.ok(rendered >= GUIDE_STEPS.length + Object.keys(SECTION_GUIDES).length,
    `rendered ${rendered} guide steps`);
});

test("rendered classes: 44px targets, focus ring, overflow guards, tokens", () => {
  // Approval/guide controls the rendered markup uses.
  assert.match(agentCss, /\.agent-exam-button, \.agent-approve \{[^}]*min-height: 48px/);
  assert.match(agentCss, /\.agent-decline, \.agent-option \{[^}]*min-height: 48px/);
  assert.match(guideCss, /\.eddy-guide-close \{[^}]*width: 44px;[^}]*height: 44px/);
  assert.match(guideCss, /\.eddy-guide-skip \{[^}]*min-height: 44px/);
  // Visible focus for panel + guide interactive elements.
  assert.match(agentCss, /\.agent-panel :focus-visible \{[^}]*outline: 3px/);
  assert.match(read("src/app/motion.css"), /:focus-visible,[\s\S]*?outline: 3px/); // canonical Stage 6 focus
  // Overflow: guide card caps at viewport width; approval text wraps.
  assert.match(guideCss, /\.eddy-guide-card \{[^}]*width: min\(560px, 100%\)/);
  assert.match(agentCss, /\.agent-approval p \{[^}]*overflow-wrap: anywhere/);
  assert.match(agentCss, /\.agent-approval-actions \{[^}]*flex-wrap: wrap/);
  // Contrast: rendered surfaces use the token pairs whose AA ratios
  // eddy-ui.test.ts measures in both themes (ink on green-soft/panel).
  assert.match(agentCss, /\.agent-approval \{[^}]*background: var\(--green-soft\)/);
  assert.match(agentCss, /\.agent-state-pill\.is-failed \{[^}]*var\(--danger-soft\)/);
  assert.match(agentCss, /\.agent-escalation, \.agent-approval \{[^}]*color: var\(--ink\)/);
  assert.match(guideCss, /\.eddy-guide-card \{[^}]*background: var\(--panel\)/);
  // Reduced motion stills Eddy surfaces.
  assert.match(agentCss, /prefers-reduced-motion: reduce/);
  assert.match(guideCss, /prefers-reduced-motion: reduce/);
});
