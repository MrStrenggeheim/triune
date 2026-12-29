// Modified for Triune.
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { getNotificationSnapshot, notify, removeNotification } from "@/lib/notifications";
import "@/listDensity.css";
import { ChatStoreSeed } from "@/storybook/StoryProviders";
import { NotificationBell } from "./NotificationCenter";
import { StreamBudgetBanner } from "./StreamBudgetBanner";

const meta = {
  title: "Components/Presence/StreamBudgetBanner",
  component: StreamBudgetBanner,
  tags: ["visual-snapshot"],
  decorators: [
    (Story) => (
      <div className="flex justify-end">
        <Story />
        <NotificationBell />
      </div>
    ),
  ],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Notifications" }));
    const body = within(canvasElement.ownerDocument.body);
    await expect(await body.findByRole("dialog", { name: "Notifications" })).toBeVisible();
    await expect(getNotificationSnapshot().entries.map((entry) => entry.id)).not.toContain(
      "stream-budget",
    );
  },
} satisfies Meta<typeof StreamBudgetBanner>;

export default meta;
type Story = StoryObj<typeof meta>;

export const OverBudget: Story = {
  name: "Stale Budget Flag Leaves History Empty",
  decorators: [
    (Story) => (
      <ChatStoreSeed seed={{ streamBudgetExceeded: true, streamBudgetBannerDismissed: false }}>
        <Story />
      </ChatStoreSeed>
    ),
  ],
};

export const DismissedEpisode: Story = {
  name: "Capacity Notice Removed, Other History Retained",
  beforeEach: () => {
    notify({ id: "stream-budget", title: "Conversation stream capacity", type: "warning" });
    const upload = notify({ title: "Upload complete", description: "report.pdf", type: "success" });
    return () => {
      removeNotification("stream-budget");
      removeNotification(upload);
    };
  },
  decorators: [
    (Story) => (
      <ChatStoreSeed seed={{ streamBudgetExceeded: true, streamBudgetBannerDismissed: true }}>
        <Story />
      </ChatStoreSeed>
    ),
  ],
};
