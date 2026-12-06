// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict";
import {
  applyMarkdownEdit,
  continueListOnEnter,
  detectLikelySecret,
  hasNote,
  MAX_NOTE_BYTES,
  noteByteLength,
  renderSafeMarkdown,
  toggleTaskLine,
  wrapUrlPaste,
} from "../notes.js";

Deno.test("renderSafeMarkdown neutralizes raw HTML, unsafe links, and remote images while rendering safe Markdown", () => {
  const md = [
    "## Production Checklist",
    "- [x] Verify replica lag",
    "- [ ] Check [Runbook](https://docs.example.test/failover)",
    "- [ ] Ignore [Bad](javascript:alert(1)) and [Data](data:text/html,hi)",
    "",
    "## Commands",
    "```sh",
    "kubectl get pods",
    "```",
    "",
    "### 2026-12-06",
    'Raw <script>alert("xss")</script> and <img src=x onerror=alert(1)> plus ![tracker](https://tracker.example/p.png).',
  ].join("\n");

  const { html, headings } = renderSafeMarkdown(md);
  assert.equal(headings.length, 3);
  assert.deepEqual(headings.map((h) => h.text), [
    "Production Checklist",
    "Commands",
    "2026-12-06",
  ]);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<img "));
  assert.ok(html.includes("[image blocked]"));
  assert.ok(!html.includes("javascript:"));
  assert.ok(!html.includes("data:text/html"));
  assert.ok(
    html.includes(
      '<a href="https://docs.example.test/failover" target="_blank" rel="noopener noreferrer">Runbook ↗</a>',
    ),
  );
  assert.ok(html.includes('data-copy-code="kubectl get pods"'));
  assert.ok(html.includes('data-task-line="1" checked'));
  assert.ok(html.includes('data-task-line="2"'));
});

Deno.test("toggleTaskLine toggles only the target checkbox line without altering surrounding text", () => {
  const md = "## Tasks\n- [ ] First item\n- [x] Second item\nPlain line";
  const checked = toggleTaskLine(md, 1, true);
  assert.equal(
    checked,
    "## Tasks\n- [x] First item\n- [x] Second item\nPlain line",
  );
  const unchecked = toggleTaskLine(checked, 2, false);
  assert.equal(
    unchecked,
    "## Tasks\n- [x] First item\n- [ ] Second item\nPlain line",
  );
  assert.equal(toggleTaskLine(md, 3, true), md);
});

Deno.test("Markdown editing helpers support dated entries, list continuation, and smart URL paste", () => {
  const dated = applyMarkdownEdit("Intro", 5, 5, "dated", {
    date: "2026-12-06",
  });
  assert.equal(dated.text, "Intro\n\n### 2026-12-06\n\n- ");

  const contTask = continueListOnEnter("- [x] Done step", 15, 15);
  assert.equal(contTask?.text, "- [x] Done step\n- [ ] ");

  const contNum = continueListOnEnter("1. Step one", 11, 11);
  assert.equal(contNum?.text, "1. Step one\n2. ");

  const exitList = continueListOnEnter("- ", 2, 2);
  assert.equal(exitList?.text, "");

  const wrapped = wrapUrlPaste(
    "Read Status Runbook now",
    5,
    19,
    "https://docs.example.test/status",
  );
  assert.equal(
    wrapped?.text,
    "Read [Status Runbook](https://docs.example.test/status) now",
  );
  assert.equal(wrapUrlPaste("Read Status", 5, 11, "javascript:alert(1)"), null);
});

Deno.test("note helpers measure UTF-8 bytes accurately and nudge on likely secrets", () => {
  assert.equal(hasNote({ notesMarkdown: "   " }), false);
  assert.equal(hasNote({ notesMarkdown: "Notes" }), true);
  assert.equal(noteByteLength("é"), 2);
  assert.equal(noteByteLength("a".repeat(MAX_NOTE_BYTES)), MAX_NOTE_BYTES);

  assert.equal(detectLikelySecret("Just ordinary runbook notes"), false);
  assert.equal(detectLikelySecret("password=synthetic-example"), true);
  assert.equal(detectLikelySecret("-----BEGIN PRIVATE KEY-----"), true);
});
