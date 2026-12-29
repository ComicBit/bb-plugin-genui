import { experimental_copyToClipboard } from "@get-bb/plugin-sdk/app";

// bb handles native desktop writes and browsers without navigator.clipboard.
export async function copyText(text: string): Promise<void> {
  if (!(await experimental_copyToClipboard({ text }))) {
    throw new Error("Clipboard unavailable.");
  }
}
