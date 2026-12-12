// Whether "Compact the conversation" is open. "Compact now" sits in the context ring's popover while the dialog is
// drawn over the whole chat, so the two meet here rather than through props.
import { create } from "zustand";

interface CompactDialogState {
  open: boolean;
}

export const useCompactDialog = create<CompactDialogState>(() => ({ open: false }));

export function openCompactDialog(): void {
  useCompactDialog.setState({ open: true });
}

export function closeCompactDialog(): void {
  useCompactDialog.setState({ open: false });
}
