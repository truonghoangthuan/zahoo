import { expect, test } from "@playwright/test";
import { dmRow, loginPwa, ONE_BY_ONE_PNG_BUFFER } from "./helpers";

test.describe("Mobile PWA interactions", () => {
  test("resolves zahoo-media image to blob URL and opens/dismisses MediaLightbox", async ({
    page,
  }) => {
    await loginPwa(page);
    await dmRow(page).click();

    const img = page.locator("img[src^='blob:']").first();
    await expect(img).toBeVisible();

    await img.click();
    const closeBtn = page.getByRole("button", { name: /Close/i }).first();
    await expect(closeBtn).toBeVisible();
    await closeBtn.click();
    await expect(closeBtn).toHaveCount(0);
  });

  test("opens MobileActionSheet with reactions and actions, and Reply populates composer banner", async ({
    page,
  }) => {
    await loginPwa(page);
    await dmRow(page).click();

    const messageBubble = page.getByText("Hey, are we still on for tomorrow?");
    await expect(messageBubble).toBeVisible();

    // Tap the "More message actions" button on the message bubble.
    const moreBtn = page.getByRole("button", { name: "More message actions" }).last();
    await moreBtn.click({ force: true });

    const sheet = page.getByRole("dialog", { name: "Message actions" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("button", { name: /React with/ }).first()).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Reply" })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Pin message" })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Save message" })).toBeVisible();

    await sheet.getByRole("button", { name: "Reply" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText(/Replying to/)).toBeVisible();
  });

  test("uses >= 16px composer font-size and uploads a PNG attachment", async ({ page }) => {
    await loginPwa(page);
    await dmRow(page).click();

    const textarea = page.locator("textarea").first();
    await expect(textarea).toBeVisible();
    const fontSize = await textarea.evaluate((el) =>
      parseFloat(window.getComputedStyle(el).fontSize)
    );
    expect(fontSize).toBeGreaterThanOrEqual(16);

    // Stage a PNG via the browser file input inside MessageComposer.
    const mediaInput = page.locator('input[type="file"][accept="image/*,video/*"]');
    await mediaInput.setInputFiles({
      name: "test-photo.png",
      mimeType: "image/png",
      buffer: ONE_BY_ONE_PNG_BUFFER,
    });

    await expect(page.getByText("test-photo.png")).toBeVisible();
    await page.getByRole("button", { name: "Send encrypted message" }).click();
    await expect(page.locator("img[src^='blob:']").nth(1)).toBeVisible();
  });

  test("toggles push notifications, locks/unlocks vault, and shows privacy shield on blur", async ({
    page,
  }) => {
    await loginPwa(page);

    const tablist = page.getByRole("tablist", { name: "Mobile navigation" });
    await tablist.getByRole("tab", { name: /Me/ }).click();

    // Toggle Push Notifications on.
    const pushSwitch = page.getByRole("switch", { name: "Push Notifications" });
    await expect(pushSwitch).toHaveAttribute("aria-checked", "false");
    await pushSwitch.click();
    await expect(pushSwitch).toHaveAttribute("aria-checked", "true");

    // Manual Lock -> LockScreen appears -> Unlock restores chats.
    await page.getByRole("button", { name: /Lock Vault/ }).click();
    await expect(page.getByRole("button", { name: /Unlock/i })).toBeVisible();

    const passwordInput = page.locator('input[type="password"]').first();
    await passwordInput.fill("password123");
    await page.getByRole("button", { name: /Unlock/i }).click();
    await expect(tablist).toBeVisible();

    // Focus-loss privacy shield.
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(
      page.getByText("Window unfocused — content hidden for privacy")
    ).toBeVisible();

    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      page.getByText("Window unfocused — content hidden for privacy")
    ).toHaveCount(0);
  });
});
