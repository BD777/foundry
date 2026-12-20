import { useEffect, useRef, useState, type DragEvent } from "react";
import type { ChatDropTarget } from "./chat-layout";
import { chatDropSlots, chatDropTarget } from "./chat-drop-target";

const dragType = "application/x-foundry-chat";

export function useChatListDrag(
  enabled: boolean,
  onMove: (chatId: string, target: ChatDropTarget) => void,
  /** Whether the chat may be dropped there; default anywhere. */
  canDrop: (chatId: string, target: ChatDropTarget) => boolean = () => true,
) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const sourceRef = useRef<string | undefined>(undefined);
  const speedRef = useRef(0);
  const [draggingId, setDraggingId] = useState<string>();
  const [target, setTarget] = useState<ChatDropTarget>();
  const end = () => {
    sourceRef.current = undefined;
    speedRef.current = 0;
    setDraggingId(undefined);
    setTarget(undefined);
  };
  useEffect(() => {
    if (!draggingId) return;
    let frame: number;
    const scroll = () => {
      viewportRef.current?.scrollBy(0, speedRef.current);
      frame = window.requestAnimationFrame(scroll);
    };
    frame = window.requestAnimationFrame(scroll);
    return () => window.cancelAnimationFrame(frame);
  }, [draggingId]);
  useEffect(() => {
    if (!enabled) end();
  }, [enabled]);

  return {
    viewportRef,
    draggingId,
    indicator: (groupId: string, chatId?: string) =>
      target && target.groupId === groupId && target.chatId === chatId
        ? target.edge
        : undefined,
    start: (event: DragEvent, chatId: string) => {
      if (!enabled) {
        event.preventDefault();
        return;
      }
      sourceRef.current = chatId;
      setDraggingId(chatId);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(dragType, chatId);
    },
    end,
    handlers: {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (
          !enabled ||
          !sourceRef.current ||
          !event.dataTransfer.types.includes(dragType)
        )
          return;
        const viewport = viewportRef.current?.getBoundingClientRect();
        speedRef.current = !viewport
          ? 0
          : event.clientY < viewport.top + 40
            ? -10
            : event.clientY > viewport.bottom - 40
              ? 10
              : 0;
        const next = chatDropTarget(
          chatDropSlots(event.currentTarget),
          event.clientY,
        );
        if (!next) return;
        if (!canDrop(sourceRef.current, next)) {
          setTarget(undefined);
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setTarget((current) =>
          current?.chatId === next.chatId &&
          current?.groupId === next.groupId &&
          current?.edge === next.edge
            ? current
            : next,
        );
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null))
          return;
        setTarget(undefined);
        speedRef.current = 0;
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        const id = sourceRef.current;
        const destination =
          id &&
          chatDropTarget(chatDropSlots(event.currentTarget), event.clientY);
        if (
          !enabled ||
          !id ||
          !destination ||
          !canDrop(id, destination) ||
          event.dataTransfer.getData(dragType) !== id
        ) {
          end();
          return;
        }
        event.preventDefault();
        onMove(id, destination);
        end();
      },
    },
  };
}
