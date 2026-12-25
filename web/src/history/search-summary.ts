import type { SearchPage } from "../types";
export function emptySearchWindow(page: SearchPage): string {
  return page.next ? "No matches yet." : "No matches";
}
