"use client";

import React from "react";

/**
 * Strip any leaked XML `<tool_call>...</tool_call>` tags if an upstream
 * OpenAI-compatible gateway streamed them before closing the tag.
 */
export function stripLeakedToolCalls(text: string): string {
  if (!text) return "";
  return text
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "")
    .replace(/<tool_call>[\s\S]*$/gi, "")
    .trim();
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

type InlineToken =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "bold"; children: InlineToken[] }
  | { type: "italic"; children: InlineToken[] }
  | { type: "strike"; children: InlineToken[] }
  | { type: "link"; label: string; href: string };

const INLINE_PATTERN =
  /(`[^`]+`|\[[^\]]+\]\(([^)]+)\)|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\s][^*]*?\*)/;

function parseInlineTokens(text: string, depth = 0): InlineToken[] {
  if (!text) return [];
  if (depth > 4) return [{ type: "text", value: text }];

  const tokens: InlineToken[] = [];
  let rest = text;

  while (rest.length > 0) {
    const match = INLINE_PATTERN.exec(rest);
    if (!match || match.index === undefined) {
      tokens.push({ type: "text", value: rest });
      break;
    }

    if (match.index > 0) {
      tokens.push({ type: "text", value: rest.slice(0, match.index) });
    }

    const tokenText = match[0];
    if (tokenText.startsWith("`") && tokenText.endsWith("`")) {
      tokens.push({ type: "code", value: tokenText.slice(1, -1) });
    } else if (tokenText.startsWith("[")) {
      const closeBracket = tokenText.indexOf("](");
      const label = closeBracket > 1 ? tokenText.slice(1, closeBracket) : tokenText;
      const href = closeBracket > 1 ? tokenText.slice(closeBracket + 2, -1).trim() : "";
      if (isSafeHttpUrl(href)) {
        tokens.push({ type: "link", label, href });
      } else {
        tokens.push({ type: "text", value: label });
      }
    } else if (
      (tokenText.startsWith("**") && tokenText.endsWith("**")) ||
      (tokenText.startsWith("__") && tokenText.endsWith("__"))
    ) {
      tokens.push({
        type: "bold",
        children: parseInlineTokens(tokenText.slice(2, -2), depth + 1),
      });
    } else if (tokenText.startsWith("~~") && tokenText.endsWith("~~")) {
      tokens.push({
        type: "strike",
        children: parseInlineTokens(tokenText.slice(2, -2), depth + 1),
      });
    } else if (tokenText.startsWith("*") && tokenText.endsWith("*")) {
      tokens.push({
        type: "italic",
        children: parseInlineTokens(tokenText.slice(1, -1), depth + 1),
      });
    } else {
      tokens.push({ type: "text", value: tokenText });
    }

    rest = rest.slice(match.index + tokenText.length);
  }

  return tokens;
}

function renderInlineTokens(tokens: InlineToken[], keyPrefix: string): React.ReactNode[] {
  return tokens.map((tok, idx) => {
    const k = `${keyPrefix}_${idx}`;
    switch (tok.type) {
      case "code":
        return (
          <code
            key={k}
            className="rounded bg-ui-elevated border border-ui-border-subtle px-1 py-0.5 text-[11px] font-mono text-ui-ink"
          >
            {tok.value}
          </code>
        );
      case "bold":
        return (
          <strong key={k} className="font-semibold text-ui-ink">
            {renderInlineTokens(tok.children, k)}
          </strong>
        );
      case "italic":
        return (
          <em key={k} className="italic text-ui-ink-secondary">
            {renderInlineTokens(tok.children, k)}
          </em>
        );
      case "strike":
        return (
          <del key={k} className="line-through text-ui-ink-muted">
            {renderInlineTokens(tok.children, k)}
          </del>
        );
      case "link":
        return (
          <a
            key={k}
            href={tok.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-ui-bull underline underline-offset-2 hover:opacity-80 break-all"
          >
            {tok.label}
          </a>
        );
      default:
        return <React.Fragment key={k}>{tok.value}</React.Fragment>;
    }
  });
}

function renderInline(text: string, keyPrefix: string): React.ReactNode {
  return renderInlineTokens(parseInlineTokens(text), keyPrefix);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isBlockStart(line: string, nextLine: string | undefined): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^```/.test(t)) return true;
  if (/^#{1,4}\s+/.test(t)) return true;
  if (/^([-*_])\1{2,}$/.test(t)) return true;
  if (/^>\s?/.test(t)) return true;
  if (/^[-*•]\s+/.test(t)) return true;
  if (/^\d+\.\s+/.test(t)) return true;
  if (t.includes("|") && nextLine && isTableSeparator(nextLine)) return true;
  return false;
}

export function MarkdownContent({
  content,
  className = "",
}: {
  content: string;
  className?: string;
}) {
  const cleaned = stripLeakedToolCalls(content).replace(/\r\n/g, "\n");
  if (!cleaned) return null;

  const lines = cleaned.split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i]?.trim().startsWith("```"))) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <div
          key={`code_${blocks.length}`}
          className="rounded-lg border border-ui-border bg-ui-canvas overflow-x-auto my-1.5"
        >
          {lang && (
            <div className="px-2.5 py-1 border-b border-ui-border-subtle text-[10px] font-mono uppercase text-ui-ink-muted">
              {lang}
            </div>
          )}
          <pre className="p-2.5 text-[11px] font-mono leading-relaxed text-ui-ink whitespace-pre">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>
      );
      continue;
    }

    // Headings (# .. ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const body = headingMatch[2]!;
      const headingClass =
        level === 1
          ? "text-[13px] font-semibold text-ui-ink pt-1"
          : level === 2
          ? "text-xs font-semibold text-ui-ink pt-1"
          : "text-[11px] font-semibold uppercase tracking-wide text-ui-ink-secondary pt-0.5";
      blocks.push(
        <div key={`h_${blocks.length}`} className={headingClass}>
          {renderInline(body, `h_${blocks.length}`)}
        </div>
      );
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      blocks.push(
        <hr key={`hr_${blocks.length}`} className="border-ui-border-subtle my-1.5" />
      );
      i += 1;
      continue;
    }

    // Markdown table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = (lines[i] ?? "").trim();
        if (!rowLine || !rowLine.includes("|")) break;
        rows.push(splitTableRow(lines[i] ?? ""));
        i += 1;
      }
      blocks.push(
        <div
          key={`tbl_${blocks.length}`}
          className="overflow-x-auto rounded-lg border border-ui-border my-1.5"
        >
          <table className="w-full border-collapse text-[11px] font-mono tabular-nums">
            <thead className="bg-ui-elevated/80 text-ui-ink-secondary">
              <tr>
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    className="px-2.5 py-1.5 text-left font-sans font-semibold border-b border-ui-border whitespace-nowrap"
                  >
                    {renderInline(h, `th_${blocks.length}_${hIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-ui-border-subtle bg-ui-canvas/60">
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td
                      key={cIdx}
                      className="px-2.5 py-1.5 text-ui-ink whitespace-nowrap"
                    >
                      {renderInline(row[cIdx] ?? "", `td_${blocks.length}_${rIdx}_${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? "").trim())) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={`bq_${blocks.length}`}
          className="border-l-2 border-ui-border pl-2.5 py-0.5 text-xs text-ui-ink-secondary italic space-y-1"
        >
          {quoteLines.map((ql, qIdx) => (
            <p key={qIdx}>{renderInline(ql, `bq_${blocks.length}_${qIdx}`)}</p>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*•]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul
          key={`ul_${blocks.length}`}
          className="list-disc pl-4 space-y-1 text-xs leading-[1.6] text-ui-ink"
        >
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `ul_${blocks.length}_${idx}`)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol
          key={`ol_${blocks.length}`}
          className="list-decimal pl-4 space-y-1 text-xs leading-[1.6] text-ui-ink"
        >
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `ol_${blocks.length}_${idx}`)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? "";
      if (paraLines.length > 0 && isBlockStart(cur, lines[i + 1])) break;
      paraLines.push(cur);
      i += 1;
    }
    blocks.push(
      <p
        key={`p_${blocks.length}`}
        className="text-xs leading-[1.6] text-ui-ink break-words"
      >
        {paraLines.map((pl, pIdx) => (
          <React.Fragment key={pIdx}>
            {pIdx > 0 && <br />}
            {renderInline(pl, `p_${blocks.length}_${pIdx}`)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <div className={`space-y-2 break-words ${className}`}>{blocks}</div>;
}

export default MarkdownContent;
