import { expect, type Page } from "@playwright/test";

// Valid 1x1 PNG buffer for file upload tests.
// Uses globalThis.Buffer at runtime for Playwright's setInputFiles without requiring @types/node.
const nodeBuffer = (
  globalThis as unknown as {
    Buffer: { from(data: string, encoding: string): Uint8Array };
  }
).Buffer;
export const ONE_BY_ONE_PNG_BUFFER = nodeBuffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

/** Signs in through the real AuthScreen against e2e/mocks/pwa-client-mock.ts. */
export async function loginPwa(page: Page) {
  await page.goto("/");
  await page.getByPlaceholder("alice_vance").fill("alice");
  await page.getByPlaceholder("••••••••••••").fill("password123");
  await page.getByRole("button", { name: "Unlock & Sign In" }).click();
  await expect(
    page.getByRole("button", { name: /Hey, are we still on for tomorrow/ })
  ).toBeVisible();
}

export function dmRow(page: Page) {
  return page.getByRole("button", { name: /Hey, are we still on for tomorrow/ });
}

export function groupRow(page: Page) {
  return page.getByRole("button", { name: /Weekend Crew/ });
}
