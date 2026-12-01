"use client";

import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { formatPublicationForDisplay } from "../../../lib/paper-display.mjs";
import type { Paper } from "../contracts";
import "./reading-tabs.css";

type DropTarget = { id: string; after: boolean };
type TabDrag = { id: string; pointerId: number; startX: number; startY: number; x: number; y: number };

function findDropTarget(strip: HTMLElement, x: number, y: number): DropTarget | null {
  const hovered = document.elementFromPoint(x, y);
  if (!strip.contains(hovered) || hovered?.closest(".reading-tab-home")) return null;

  const tabs = strip.querySelectorAll<HTMLElement>("[data-reading-tab-item]");
  const next = Array.from(tabs).find((tab) => {
    const bounds = tab.getBoundingClientRect();
    return x < bounds.left + bounds.width / 2;
  });
  const id = (next ?? tabs[tabs.length - 1])?.dataset.readingTabItem;
  return id ? { id, after: !next } : null;
}

export function ReadingTabs({ papers, activePaperId, busy, failedPaperIds, onSelect, onClose, onReorder }: {
  papers: Paper[];
  activePaperId: string | null;
  busy: boolean;
  failedPaperIds: Set<string>;
  onSelect: (paperId: string | null) => void;
  onClose: (paperId: string) => void;
  onReorder: (paperId: string, targetId: string, after: boolean) => void;
}) {
  const tabsRef = useRef<HTMLElement>(null);
  const dragRef = useRef<TabDrag | null>(null);
  const movedRef = useRef(false);
  const dragFrameRef = useRef<number | null>(null);
  const [dragPreview, setDragPreview] = useState<{ id: string; target: DropTarget | null } | null>(null);
  const canReorder = !busy && papers.length > 1;

  useEffect(() => {
    tabsRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activePaperId, papers.length]);

  useEffect(() => () => {
    if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
  }, []);

  const clearDrag = () => {
    dragRef.current = null;
    if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
    dragFrameRef.current = null;
    setDragPreview(null);
  };

  const previewDrag = () => {
    dragFrameRef.current = null;
    const drag = dragRef.current;
    const strip = tabsRef.current;
    if (!drag || !strip) return;

    const previousScroll = strip.scrollLeft;
    const { left, right, top, bottom } = strip.getBoundingClientRect();
    if (drag.y >= top && drag.y < bottom && drag.x >= left && drag.x <= right) {
      if (drag.x < left + 36) strip.scrollLeft -= 10;
      if (drag.x > right - 36) strip.scrollLeft += 10;
    }
    const drop = findDropTarget(strip, drag.x, drag.y);
    const target = drop?.id === drag.id ? null : drop;
    setDragPreview((current) =>
      current?.id === drag.id && current.target?.id === target?.id && current.target?.after === target?.after
        ? current : { id: drag.id, target },
    );
    if (strip.scrollLeft !== previousScroll) dragFrameRef.current = requestAnimationFrame(previewDrag);
  };

  const startDrag = (event: PointerEvent<HTMLButtonElement>, id: string) => {
    if (!event.isPrimary || event.button !== 0 || dragRef.current) return;
    movedRef.current = false;
    if (!canReorder || event.pointerType === "touch") return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const { pointerId, clientX: x, clientY: y } = event;
    dragRef.current = { id, pointerId, startX: x, startY: y, x, y };
  };

  const moveDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!canReorder || drag?.pointerId !== event.pointerId) return;
    if (!movedRef.current && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
    movedRef.current = true;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (dragFrameRef.current === null) dragFrameRef.current = requestAnimationFrame(previewDrag);
  };

  const finishDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    const strip = tabsRef.current;
    movedRef.current ||= Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= 5;
    const target = canReorder && movedRef.current && strip
      ? findDropTarget(strip, event.clientX, event.clientY) : null;
    clearDrag();
    if (target && target.id !== drag.id) onReorder(drag.id, target.id, target.after);
  };

  const cancelDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) clearDrag();
  };

  const navigate = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && dragRef.current) {
      event.stopPropagation();
      movedRef.current = true;
      clearDrag();
      return;
    }
    if (busy || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) || !(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "tab") return;
    const tabs = Array.from(tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const current = tabs.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault();
    tabs[next]?.focus({ preventScroll: true });
    onSelect(tabs[next]?.dataset.readingTab || null);
  };

  return <nav ref={tabsRef} className={`reading-tabs${canReorder ? " is-reorderable" : ""}`} role="tablist" aria-label="文献库与论文标签" aria-busy={busy} onKeyDown={navigate}>
    <button type="button" id="reading-tab-library" className="reading-tab-home" role="tab" aria-selected={!activePaperId}
      aria-controls="reading-panel-library" data-reading-tab="" tabIndex={activePaperId ? -1 : 0} disabled={busy} onClick={() => onSelect(null)}>文献库</button>
    {papers.map((paper) => {
      const publication = formatPublicationForDisplay(paper.source, paper.date);
      const target = canReorder && dragPreview?.target?.id === paper.id ? dragPreview.target : null;
      return <div key={paper.id} data-reading-tab-item={paper.id} role="presentation"
        className={`reading-tab${activePaperId === paper.id ? " is-active" : ""}${canReorder && dragPreview?.id === paper.id ? " is-dragging" : ""}${target ? (target.after ? " is-drop-after" : " is-drop-before") : ""}`}>
        <button type="button" id={`reading-tab-${paper.id}`} className="reading-tab-select" role="tab" aria-selected={activePaperId === paper.id}
          aria-controls={`reading-panel-${paper.id}`} data-reading-tab={paper.id} tabIndex={activePaperId === paper.id ? 0 : -1}
          title={[paper.title, publication, canReorder ? "拖动调整标签顺序" : ""].filter(Boolean).join("\n")} disabled={busy}
          onPointerDown={(event) => startDrag(event, paper.id)} onPointerMove={moveDrag} onPointerUp={finishDrag}
          onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag}
          onClick={(event) => { if (!event.detail || !movedRef.current) onSelect(paper.id); }}>
          <span className="reading-tab-label">
            <span>{paper.title}</span>
            {publication && <span className="reading-tab-publication">{publication}</span>}
          </span>
          {failedPaperIds.has(paper.id) && <small className="reading-tab-error" aria-label="保存未完成" title="保存未完成，请切回论文重试">!</small>}
        </button>
        <button type="button" className="reading-tab-close" data-reading-close={paper.id} aria-label={`关闭《${paper.title}》`}
          title="关闭这篇论文" disabled={busy} onClick={() => onClose(paper.id)}>×</button>
      </div>;
    })}
  </nav>;
}
