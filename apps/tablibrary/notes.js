// SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

export const MAX_NOTE_BYTES = 256 * 1024;

const utf8Encoder = new TextEncoder();

export function noteByteLength(text) {
  return utf8Encoder.encode(String(text || "")).length;
}

export function hasNote(tab) {
  return typeof tab?.notesMarkdown === "string" &&
    tab.notesMarkdown.trim().length > 0;
}

export function formatByteSize(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function detectLikelySecret(text) {
  if (typeof text !== "string" || !text) return false;
  return /(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*\S+|-----BEGIN (?:RSA |OPENSSH |EC |PGP )?PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/i
    .test(text);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function safeHttpUrl(raw) {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    // Reject malformed or non-HTTP(S) schemes.
  }
  return null;
}

function formatInline(rawText) {
  // Extract inline code spans first so formatting rules do not mutate code.
  const codeSlots = [];
  let text = String(rawText).replace(/`([^`]+)`/g, (_, inner) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${escapeHtml(inner)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Replace Markdown images before links so remote images never fetch.
  const tokenSlots = [];
  const stash = (html) => {
    const idx = tokenSlots.length;
    tokenSlots.push(html);
    return `\u0000TOK${idx}\u0000`;
  };

  text = text.replace(
    /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    () => stash('<span class="note-sanitized-tag">[image blocked]</span>'),
  );

  text = text.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_full, label, href) => {
      const safe = safeHttpUrl(href);
      if (!safe) return stash(escapeHtml(label));
      return stash(
        `<a href="${
          escapeHtml(safe)
        }" target="_blank" rel="noopener noreferrer">${
          escapeHtml(label)
        } ↗</a>`,
      );
    },
  );

  let html = escapeHtml(text);
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  // deno-lint-ignore no-control-regex
  html = html.replace(/\u0000TOK(\d+)\u0000/g, (_, i) => tokenSlots[Number(i)]);
  // deno-lint-ignore no-control-regex
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSlots[Number(i)]);
  return html;
}

/**
 * Renders Markdown to sanitized HTML with interactive checkboxes, copyable
 * fenced code blocks, and an outline list. Raw HTML and images are blocked;
 * only validated http/https links render as anchors.
 */
export function renderSafeMarkdown(src = "") {
  const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
  let html = "";
  let listMode = null; // "ul" | "ol" | "task"
  let inCode = false;
  let codeLang = "";
  let codeLines = [];
  const headings = [];

  const closeList = () => {
    if (!listMode) return;
    html += listMode === "ol" ? "</ol>" : "</ul>";
    listMode = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.trimEnd();

    if (/^```/.test(line)) {
      if (!inCode) {
        closeList();
        inCode = true;
        codeLang = line.slice(3).trim().slice(0, 32) || "text";
        codeLines = [];
      } else {
        const codeText = codeLines.join("\n");
        html +=
          `<div class="note-code-block"><div class="note-code-head"><span>${
            escapeHtml(codeLang)
          }</span><button type="button" class="note-code-copy" data-copy-code="${
            escapeHtml(codeText)
          }">Copy</button></div><pre>${escapeHtml(codeText)}</pre></div>`;
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }

    const taskMatch = line.match(/^\s*-\s+\[([ xX])\]\s+(.*)$/);
    if (taskMatch) {
      if (listMode !== "task") {
        closeList();
        html += '<ul class="note-task-list">';
        listMode = "task";
      }
      const checked = taskMatch[1].toLowerCase() === "x";
      html += `<li class="note-task-item${
        checked ? " is-done" : ""
      }"><input type="checkbox" data-task-line="${i}"${
        checked ? " checked" : ""
      }><span>${formatInline(taskMatch[2])}</span></li>`;
      continue;
    }

    const ulMatch = line.match(/^\s*[-*]\s+(.*)$/);
    if (ulMatch) {
      if (listMode !== "ul") {
        closeList();
        html += "<ul>";
        listMode = "ul";
      }
      html += `<li>${formatInline(ulMatch[1])}</li>`;
      continue;
    }

    const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (olMatch) {
      if (listMode !== "ol") {
        closeList();
        html += "<ol>";
        listMode = "ol";
      }
      html += `<li>${formatInline(olMatch[1])}</li>`;
      continue;
    }

    closeList();

    if (/^\s*---+\s*$/.test(line)) {
      html += "<hr>";
      continue;
    }

    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      html += `<blockquote>${formatInline(quoteMatch[1])}</blockquote>`;
      continue;
    }

    const hMatch = line.match(/^(#{1,3})\s+(.*)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const headingText = hMatch[2].trim();
      const id = `note-heading-${headings.length}`;
      headings.push({ id, level, text: headingText });
      html += `<h${level} id="${id}">${formatInline(headingText)}</h${level}>`;
      continue;
    }

    if (!line.trim()) continue;
    html += `<p>${formatInline(line)}</p>`;
  }

  if (inCode) {
    const codeText = codeLines.join("\n");
    html += `<div class="note-code-block"><div class="note-code-head"><span>${
      escapeHtml(codeLang)
    }</span><button type="button" class="note-code-copy" data-copy-code="${
      escapeHtml(codeText)
    }">Copy</button></div><pre>${escapeHtml(codeText)}</pre></div>`;
  }
  closeList();

  return { html, headings };
}

export function toggleTaskLine(markdown, lineIndex, checked) {
  const normalized = String(markdown || "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lineIndex < 0 || lineIndex >= lines.length) return normalized;
  const line = lines[lineIndex];
  if (!/^\s*-\s+\[[ xX]\]\s+/.test(line)) return normalized;
  lines[lineIndex] = checked
    ? line.replace(/^(\s*-\s+\[)[ xX](\]\s+)/, "$1x$2")
    : line.replace(/^(\s*-\s+\[)[ xX](\]\s+)/, "$1 $2");
  return lines.join("\n");
}

function todayIsoDate(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function applyMarkdownEdit(
  text,
  selStart,
  selEnd,
  action,
  { date = todayIsoDate() } = {},
) {
  const val = String(text || "");
  const start = Math.max(0, Math.min(selStart, val.length));
  const end = Math.max(start, Math.min(selEnd, val.length));
  const sel = val.slice(start, end);
  let replacement = sel;
  let nextStart = start;
  let nextEnd = start;

  if (action === "bold") {
    const inner = sel || "bold text";
    replacement = `**${inner}**`;
    nextStart = start + 2;
    nextEnd = nextStart + inner.length;
  } else if (action === "italic") {
    const inner = sel || "italic text";
    replacement = `*${inner}*`;
    nextStart = start + 1;
    nextEnd = nextStart + inner.length;
  } else if (action === "code") {
    if (sel.includes("\n")) {
      replacement = `\`\`\`\n${sel}\n\`\`\``;
      nextStart = start + replacement.length;
      nextEnd = nextStart;
    } else {
      const inner = sel || "code";
      replacement = `\`${inner}\``;
      nextStart = start + 1;
      nextEnd = nextStart + inner.length;
    }
  } else if (action === "link") {
    const label = sel || "link text";
    replacement = `[${label}](https://example.com)`;
    nextStart = start + label.length + 3;
    nextEnd = start + replacement.length - 1;
  } else if (action === "task") {
    const prefix = start === 0 || val[start - 1] === "\n" ? "" : "\n";
    replacement = `${prefix}- [ ] ${sel}`;
    nextStart = start + replacement.length;
    nextEnd = nextStart;
  } else if (action === "h2") {
    const prefix = start === 0 || val[start - 1] === "\n" ? "" : "\n";
    const inner = sel || "Section";
    replacement = `${prefix}## ${inner}`;
    nextStart = start + prefix.length + 3;
    nextEnd = nextStart + inner.length;
  } else if (action === "dated") {
    const prefix = start === 0 ? "" : (val[start - 1] === "\n" ? "\n" : "\n\n");
    replacement = `${prefix}### ${date}\n\n- `;
    nextStart = start + replacement.length;
    nextEnd = nextStart;
  } else {
    return { text: val, selectionStart: start, selectionEnd: end };
  }

  return {
    text: val.slice(0, start) + replacement + val.slice(end),
    selectionStart: nextStart,
    selectionEnd: nextEnd,
  };
}

export function continueListOnEnter(text, selStart, selEnd) {
  const val = String(text || "");
  if (selStart !== selEnd) return null;
  const lineStart = val.lastIndexOf("\n", selStart - 1) + 1;
  const line = val.slice(lineStart, selStart);
  const match = line.match(/^(\s*)(-\s+\[[ xX]\]\s+|[-*]\s+|(\d+)\.\s+)(.*)$/);
  if (!match) return null;
  const [, indent, marker, numStr, rest] = match;
  // Pressing Enter on an empty bullet exits the list cleanly.
  if (!rest.trim()) {
    const nextText = val.slice(0, lineStart) + val.slice(selStart);
    return { text: nextText, cursor: lineStart };
  }
  const nextMarker = numStr
    ? `${Number(numStr) + 1}. `
    : marker.replace(/\[[xX]\]/, "[ ]");
  const insertion = `\n${indent}${nextMarker}`;
  return {
    text: val.slice(0, selStart) + insertion + val.slice(selEnd),
    cursor: selStart + insertion.length,
  };
}

export function wrapUrlPaste(text, selStart, selEnd, pasted) {
  const val = String(text || "");
  if (selStart === selEnd) return null;
  const safe = safeHttpUrl(String(pasted || ""));
  if (!safe) return null;
  const sel = val.slice(selStart, selEnd);
  if (sel.includes("\n")) return null;
  const replacement = `[${sel}](${safe})`;
  return {
    text: val.slice(0, selStart) + replacement + val.slice(selEnd),
    cursor: selStart + replacement.length,
  };
}

export function formatRelativeNoteTime(iso, nowMs = Date.now()) {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 45) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

export function noteDownloadFilename(tab) {
  const base = String(tab?.title || tab?.url || "page-note")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "page-note";
  return `${base}.md`;
}
export function serializeNoteSave(save) {
  let pending = Promise.resolve();
  return (...args) => {
    const run = pending.then(() => save(...args));
    pending = run.then(() => undefined, () => undefined);
    return run;
  };
}
