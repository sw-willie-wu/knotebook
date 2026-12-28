import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { ChatSegments } from "./ChatText";
import type { AnswerTree, MdBlock, MdInline } from "./answer-tree";

interface Shared {
  siteOrigin?: string;
  onNavigate?: (href: string) => void;
  noteTitles?: ReadonlyMap<string, string>;
}

interface ChatMarkdownProps extends Shared {
  tree: AnswerTree;
}

const ALIGN_CLASS = { left: "text-left", center: "text-center", right: "text-right" } as const;

// Every case below is explicit and the defaults only show text: nothing is built from a node whose kind is not listed.
// Text leaves, code and source all reach the page as text children or through ChatSegments, which creates only links to notes.
function renderInline(node: MdInline, key: number, shared: Shared): ReactNode {
  switch (node.k) {
    case "text":
      return <ChatSegments key={key} text={node.text} before={node.before} {...shared} />;
    case "code":
      return (
        <code key={key} className="rounded bg-muted px-1 font-mono text-[0.9em]">
          {node.text}
        </code>
      );
    case "em":
      return <em key={key}>{renderInlines(node.children, shared)}</em>;
    case "strong":
      return <strong key={key}>{renderInlines(node.children, shared)}</strong>;
    case "del":
      return <del key={key}>{renderInlines(node.children, shared)}</del>;
    case "br":
      return <br key={key} />;
    default: {
      const text = (node as { text?: unknown }).text;
      return typeof text === "string" ? text : null;
    }
  }
}

function renderInlines(nodes: MdInline[], shared: Shared): ReactNode {
  return nodes.map((n, i) => renderInline(n, i, shared));
}

function listStart(start: number | null): number | undefined {
  return typeof start === "number" && Number.isSafeInteger(start) ? start : undefined;
}

function Source({ text, shared }: { text: string; shared: Shared }) {
  return (
    <div>
      <ChatSegments text={text} {...shared} />
    </div>
  );
}

function Table({ block, shared }: { block: Extract<MdBlock, { k: "table" }>; shared: Shared }) {
  const { t } = useTranslation();
  const cellClass = (i: number) => {
    const align = block.align[i];
    return `border border-border px-2 py-1 align-top [overflow-wrap:break-word] ${align ? ALIGN_CLASS[align] : ""}`;
  };
  return (
    <div
      role="region"
      aria-label={t("chat.answer.table")}
      tabIndex={0}
      className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <table className="border-collapse text-sm in-data-note-text:text-base">
        <thead>
          <tr>
            {block.head.map((cell, i) => (
              <th key={i} scope="col" className={`${cellClass(i)} font-semibold`}>
                {renderInlines(cell, shared)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, i) => (
                <td key={i} className={cellClass(i)}>
                  {renderInlines(cell, shared)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function renderBlock(block: MdBlock, key: number, shared: Shared, inList: boolean): ReactNode {
  switch (block.k) {
    case "p":
      return <p key={key}>{renderInlines(block.children, shared)}</p>;
    case "h":
      return (
        <p key={key} className={`text-sm in-data-note-text:text-base ${block.level === 1 || block.level === 2 ? "font-bold" : "font-semibold"}`}>
          {renderInlines(block.children, shared)}
        </p>
      );
    case "code": {
      const info = block.info.trim();
      return (
        <div key={key}>
          {info !== "" && <div className="text-xs text-muted-foreground">{info}</div>}
          <pre className="m-0 whitespace-pre-wrap font-mono text-sm [overflow-wrap:anywhere]">
            <code>{block.text}</code>
          </pre>
        </div>
      );
    }
    case "quote":
      return (
        <blockquote key={key} className="space-y-[1lh] border-s-2 border-border ps-3 text-muted-foreground">
          {renderBlocks(block.children, shared, false)}
        </blockquote>
      );
    case "list": {
      const items = block.items.map((item, i) => (
        <li key={i} className={block.tight ? undefined : "space-y-[1lh]"}>
          {renderBlocks(item, shared, true)}
        </li>
      ));
      const gaps = !block.tight && "space-y-[1lh]";
      return block.ordered ? (
        <ol key={key} className={cn("list-decimal ps-5", gaps)} start={listStart(block.start)}>
          {items}
        </ol>
      ) : (
        <ul key={key} className={cn("ps-5", inList ? "list-[circle]" : "list-disc", gaps)}>
          {items}
        </ul>
      );
    }
    case "hr":
      return <hr key={key} className="border-border" />;
    case "table":
      return <Table key={key} block={block} shared={shared} />;
    case "source":
      return <Source key={key} text={block.text} shared={shared} />;
    default: {
      const text = (block as { text?: unknown }).text;
      return typeof text === "string" ? <Source key={key} text={text} shared={shared} /> : null;
    }
  }
}

function renderBlocks(blocks: MdBlock[], shared: Shared, inList: boolean): ReactNode {
  return blocks.map((b, i) => renderBlock(b, i, shared, inList));
}

interface TopBlockProps extends Shared {
  src: string;
  block: MdBlock;
}

// `src` stands for `block`: equal source text parses to an equal block, so only a changed block renders again.
const TopBlock = memo(
  function TopBlock({ block, siteOrigin, onNavigate, noteTitles }: TopBlockProps) {
    return <div dir="auto">{renderBlock(block, 0, { siteOrigin, onNavigate, noteTitles }, false)}</div>;
  },
  (a, b) => a.src === b.src && a.siteOrigin === b.siteOrigin && a.onNavigate === b.onNavigate && a.noteTitles === b.noteTitles,
);

/** An answer's Markdown tree as the safe subset of elements; links come only from `ChatSegments`. */
export function ChatMarkdown({ tree, siteOrigin, onNavigate, noteTitles }: ChatMarkdownProps) {
  return (
    <div className="space-y-[1lh] whitespace-pre-wrap [overflow-wrap:anywhere]">
      {tree.blocks.map((b, i) => (
        <TopBlock key={i} src={b.src} block={b.block} siteOrigin={siteOrigin} onNavigate={onNavigate} noteTitles={noteTitles} />
      ))}
    </div>
  );
}
