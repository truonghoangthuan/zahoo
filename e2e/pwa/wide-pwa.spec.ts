import { expect, test } from "@playwright/test";
import { dmRow, loginPwa, ONE_BY_ONE_PNG_BUFFER } from "./helpers";

test.describe("Wide-screen PWA (1280x800)", () => {
  test("renders two-pane AppShell without bottom tab bar or Windows titlebar", async ({
    page,
  }) => {
    await loginPwa(page);

    // No bottom tab bar, no Windows titlebar.
    await expect(page.getByRole("tablist", { name: "Mobile navigation" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Minimize window" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Close window" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Phone Drop/i })).toHaveCount(0);

    // Two-pane layout: Sidebar conversation list + Chat Stage after opening DM.
    await dmRow(page).click();
    await expect(page.getByText("Hey, are we still on for tomorrow?").first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Toggle vault inspector|Inspector/i })).toBeVisible();
  });

  test("shows Web Push toggle and hides Windows tray/startup controls in ProfileModal", async ({
    page,
  }) => {
    await loginPwa(page);

    await page.getByRole("button", { name: /Profile & Settings|Settings/i }).first().click();

    await expect(page.getByRole("switch", { name: "Push Notifications" })).toBeVisible();
    await expect(page.getByText("Minimize to system tray on close")).toHaveCount(0);
    await expect(
      page.getByText("Launch minimized to the system tray at Windows sign-in")
    ).toHaveCount(0);
  });

  test("attaches a file via browser file picker and opens desktop ContextMenu on right-click", async ({
    page,
  }) => {
    await loginPwa(page);
    await dmRow(page).click();

    const mediaInput = page.locator('input[type="file"][accept="image/*,video/*"]');
    await mediaInput.setInputFiles({
      name: "wide-shot.png",
      mimeType: "image/png",
      buffer: ONE_BY_ONE_PNG_BUFFER,
    });
    await expect(page.getByText("wide-shot.png")).toBeVisible();
    await page.getByRole("button", { name: "Send encrypted message" }).click();
    await expect(page.locator("img[src^='blob:']").nth(1)).toBeVisible();

    // Right-click message bubble -> desktop ContextMenu (role="menu") opens.
    await page.getByText("Hey, are we still on for tomorrow?").last().click({
      button: "right",
    });
    await expect(page.getByRole("menu", { name: "Message actions" })).toBeVisible();
  });
});
