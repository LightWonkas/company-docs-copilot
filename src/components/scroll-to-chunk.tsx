"use client";

import { useEffect } from "react";

/**
 * Scrolls to the cited chunk. A component, not an inline <script>: the id
 * comes from the URL, and anything interpolated into script text can close
 * the tag and run as code.
 */
export function ScrollToChunk({ chunkId }: { chunkId: string }) {
  useEffect(() => {
    document.getElementById(chunkId)?.scrollIntoView({ block: "center" });
  }, [chunkId]);
  return null;
}
