// Modified for Triune.
import type { Meta, StoryObj } from "@storybook/react-vite";
import { PoweredByTriune } from "./PoweredByTriune";

const meta = {
  title: "Components/PoweredByTriune",
  component: PoweredByTriune,
  tags: ["visual-snapshot"],
} satisfies Meta<typeof PoweredByTriune>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
