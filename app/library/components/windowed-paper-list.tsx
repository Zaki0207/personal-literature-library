"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Paper } from "../contracts";

const groupSize = 8;
const smallListLimit = 40;

type Props = {
  papers: Paper[];
  titles?: boolean;
  suspended: boolean;
  pinnedIds?: (string | null | undefined)[];
  renderPaper: (paper: Paper) => ReactNode;
};

export function WindowedPaperList({ papers, titles, suspended, pinnedIds, renderPaper }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState<Set<number>>(() => new Set([0]));
  const [focused, setFocused] = useState<number | null>(null);
  const groupCount = papers.length > smallListLimit ? Math.ceil(papers.length / groupSize) : 0;

  useLayoutEffect(() => {
    const container = root.current;
    if (!container || suspended || !groupCount) return;
    const intersection = new IntersectionObserver((entries) => {
      setVisible((previous) => {
        const next = new Set(previous);
        for (const entry of entries) {
          const index = Number((entry.target as HTMLElement).dataset.paperGroup);
          if (entry.isIntersecting) next.add(index);
          else next.delete(index);
        }
        return next;
      });
    }, { rootMargin: "100% 0px" });
    const resize = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const group = entry.target as HTMLElement;
        const height = entry.borderBoxSize[0]?.blockSize;
        if (height && !group.hasAttribute("data-placeholder")) {
          group.style.setProperty("--measured-height", height + "px");
        }
      }
    });
    for (const group of container.children) {
      intersection.observe(group);
      resize.observe(group);
    }
    return () => { intersection.disconnect(); resize.disconnect(); };
  }, [groupCount, suspended, titles]);

  if (!groupCount) return titles ? <ul>{papers.map(renderPaper)}</ul> : <>{papers.map(renderPaper)}</>;
  const Group = titles ? "ul" : "div";
  return <div ref={root} className={titles ? "windowed-titles" : "windowed-cards"}
    onFocusCapture={(event) => {
      const group = event.target.closest<HTMLElement>("[data-paper-group]");
      if (group) setFocused(Number(group.dataset.paperGroup));
    }}
    onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null); }}>
    {Array.from({ length: groupCount }, (_, index) => {
      const rows = papers.slice(index * groupSize, (index + 1) * groupSize);
      const show = visible.has(index) || focused === index || rows.some((paper) => pinnedIds?.includes(paper.id));
      return <Group key={index} data-paper-group={index} data-placeholder={show ? undefined : true}
        aria-hidden={show ? undefined : true}
        style={show ? undefined : { height: `var(--measured-height, ${rows.length * (titles ? 52 : 320)}px)` }}>
        {show && rows.map(renderPaper)}
      </Group>;
    })}
  </div>;
}
