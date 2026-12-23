import { expect, test } from "@playwright/test";
import { dmRow, loginPwa } from "./helpers";

test.describe("Mobile PWA navigation", () => {
  test("shows bottom tab bar, hides desktop titlebar & Phone Drop, and switches tabs", async ({
    page,
  }) => {
    await loginPwa(page);

    const tablist = page.getByRole("tablist", { name: "Mobile navigation" });
    await expect(tablist).toBeVisible();
    await expect(tablist.getByRole("tab", { name: /Chats/ })).toBeVisible();
    await expect(tablist.getByRole("tab", { name: /Contacts/ })).toBeVisible();
    await expect(tablist.getByRole("tab", { name: /Saved/ })).toBeVisible();
    await expect(tablist.getByRole("tab", { name: /Me/ })).toBeVisible();

    // Desktop-only controls must be absent on PWA mobile.
    await expect(page.getByRole("button", { name: "Minimize window" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Close window" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Phone Drop/i })).toHaveCount(0);

    // Contacts tab shows pending request badge, incoming request, and Note to Self shortcut.
    const contactsTab = tablist.getByRole("tab", { name: /Contacts/ });
    await expect(contactsTab).toContainText("1");
    await contactsTab.click();
    await expect(page.getByText("Dana Park")).toBeVisible();
    await expect(page.getByText("Note to Self")).toBeVisible();

    // Return to Chats tab, save a message from the DM, then verify Saved tab shows it
    // (fresh onLogin does not hydrate savedBookmarks until reload/unlock — see task-6 report).
    await tablist.getByRole("tab", { name: /Chats/ }).click();
    await dmRow(page).click();
    await page.getByRole("button", { name: "More message actions" }).first().click({ force: true });
    const sheet = page.getByRole("dialog", { name: "Message actions" });
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "Save message" }).click();
    await page.getByRole("button", { name: "Back to chats" }).click();
    await expect(tablist).toBeVisible();

    // Saved tab shows bookmarked message.
    await tablist.getByRole("tab", { name: /Saved/ }).click();
    await expect(page.getByText("Check out this photo!")).toBeVisible();

    // Me tab shows profile card, Lock Vault button, and Push toggle.
    await tablist.getByRole("tab", { name: /Me/ }).click();
    await expect(page.getByText("Alice Vance")).toBeVisible();
    await expect(page.getByRole("button", { name: /Lock Vault/ })).toBeVisible();
    await expect(page.getByRole("switch", { name: "Push Notifications" })).toBeVisible();

    // Return to Chats tab.
    await tablist.getByRole("tab", { name: /Chats/ }).click();
    await expect(dmRow(page)).toBeVisible();
  });

  test("enters full-screen chat view and returns via Back button and browser history", async ({
    page,
  }) => {
    await loginPwa(page);

    const tablist = page.getByRole("tablist", { name: "Mobile navigation" });
    await dmRow(page).click();

    // Bottom tab bar hidden, Back button visible.
    await expect(tablist).toHaveCount(0);
    const backBtn = page.getByRole("button", { name: "Back to chats" });
    await expect(backBtn).toBeVisible();

    // Tap Back button -> returns to Chats list with tab bar restored.
    await backBtn.click();
    await expect(tablist).toBeVisible();
    await expect(dmRow(page)).toBeVisible();

    // Open conversation again and verify browser Back (History API) returns to Chats list.
    await dmRow(page).click();
    await expect(tablist).toHaveCount(0);
    await expect(backBtn).toBeVisible();

    await page.goBack();
    await expect(tablist).toBeVisible();
    await expect(dmRow(page)).toBeVisible();
  });
});
