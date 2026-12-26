import { type DragEvent, useEffect, useRef, useState } from "react";

const isFileDrag = (dataTransfer: DataTransfer | null) =>
  !!dataTransfer && dataTransfer.types.includes("Files");
const isImageFileDrag = (dataTransfer: DataTransfer | null) => {
  if (!isFileDrag(dataTransfer) || !dataTransfer) return false;
  const items = Array.from(dataTransfer.items ?? []);
  if (items.length === 0) return true;
  return items.some(
    (item) =>
      item.kind === "file" && (!item.type || item.type.startsWith("image/")),
  );
};
/** Nested drag targets share one overlay; the composer handles its own drops. */
export function useImageDrop(
  locked: boolean,
  addImages: (files: File[]) => void,
) {
  const dragDepthRef = useRef(0);
  const [fileDragOver, setFileDragOver] = useState(false);
  const clearFileDrag = () => {
    dragDepthRef.current = 0;
    setFileDragOver(false);
  };
  useEffect(() => {
    if (!fileDragOver) return;
    if (locked) {
      dragDepthRef.current = 0;
      setFileDragOver(false);
      return;
    }
    if (
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    )
      return;
    const clear = () => {
      dragDepthRef.current = 0;
      setFileDragOver(false);
    };
    window.addEventListener("blur", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("blur", clear);
      window.removeEventListener("drop", clear);
    };
  }, [locked, fileDragOver]);
  return {
    fileDragOver,
    handlers: {
      onDragEnter(event: DragEvent<HTMLElement>) {
        if (locked || !isImageFileDrag(event.dataTransfer)) return;
        dragDepthRef.current++;
        setFileDragOver(true);
      },
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!isFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        if (locked || !isImageFileDrag(event.dataTransfer)) {
          event.dataTransfer.dropEffect = "none";
          return;
        }
        event.dataTransfer.dropEffect = "copy";
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (dragDepthRef.current === 0) return;
        if (
          event.currentTarget?.contains &&
          !event.currentTarget.contains(event.relatedTarget as Node | null)
        ) {
          clearFileDrag();
          return;
        }
        dragDepthRef.current--;
        if (dragDepthRef.current === 0) setFileDragOver(false);
      },
      onDragEnd: clearFileDrag,
      onDropCapture: clearFileDrag,
      onDrop(event: DragEvent<HTMLElement>) {
        clearFileDrag();
        if (!isFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        if (locked || !isImageFileDrag(event.dataTransfer)) return;
        addImages(Array.from(event.dataTransfer.files));
      },
    },
  };
}
