// Modified for Triune.
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import type { Host } from "@/hooks/useHosts";
import "@/listDensity.css";
import { StoryQueryRouter } from "@/storybook/StoryProviders";
import { WorkspacePickerDialog } from "./WorkspacePickerDialog";
import {
  seedFilesystem,
  storyDirectory,
  storyFile,
  workspaceStoryHome,
  workspaceStoryHost,
  workspaceStoryProjects,
} from "./workspaceStoryFixtures";

const projectEntries = [
  storyDirectory(`${workspaceStoryProjects}/api`),
  storyDirectory(`${workspaceStoryProjects}/app`),
  storyDirectory(`${workspaceStoryProjects}/ml experiments`),
  storyDirectory(`${workspaceStoryProjects}/.git`),
  storyFile(`${workspaceStoryProjects}/README.md`, 2048),
];

function storyBody(canvasElement: HTMLElement) {
  return within(canvasElement.ownerDocument.body);
}

const meta = {
  title: "Components/Workspace/WorkspacePickerDialog",
  component: WorkspacePickerDialog,
  tags: ["visual-snapshot"],
  args: {
    open: true,
    onOpenChange: () => undefined,
    hostId: workspaceStoryHost,
    initialPath: workspaceStoryProjects,
    onConfirm: () => undefined,
  },
  play: async ({ canvasElement }) => {
    const body = storyBody(canvasElement);
    await expect(await body.findByRole("button", { name: /Laptop/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  },
  decorators: [
    (Story, context) => (
      <StoryQueryRouter
        seed={(queryClient) => {
          queryClient.setQueryData<Host[]>(
            ["hosts", { includeSandbox: false }],
            [{ host_id: workspaceStoryHost, name: "Laptop", owner: "story", status: "online" }],
          );
          seedFilesystem(queryClient, workspaceStoryProjects, projectEntries);
          seedFilesystem(queryClient, "", [
            storyDirectory(`${workspaceStoryHome}/projects`),
            storyDirectory(`${workspaceStoryHome}/Downloads`),
          ]);
          const now = Math.floor(Date.now() / 1000);
          queryClient.setQueryData(
            ["host-worktrees", workspaceStoryHost, workspaceStoryProjects],
            context.name === "Full Single Pane"
              ? []
              : [
                  {
                    path: workspaceStoryProjects,
                    branch: "main",
                    is_main: true,
                    detached: false,
                  },
                  ...(context.name === "Main Checkout Only"
                    ? []
                    : [
                        {
                          path: `${workspaceStoryHome}/worktrees/agentic-layouts`,
                          branch: "agentic/layouts",
                          is_main: false,
                          detached: false,
                          updated_at: now - 2 * 3600,
                        },
                        {
                          path: `${workspaceStoryHome}/worktrees/command-palette`,
                          branch: "feature/command-palette",
                          is_main: false,
                          detached: false,
                          updated_at: now - 6 * 3600,
                        },
                        {
                          path: `${workspaceStoryHome}/worktrees/streaming-status`,
                          branch: "feature/streaming-status",
                          is_main: false,
                          detached: false,
                          updated_at: now - 24 * 3600,
                        },
                      ]),
                ],
          );
        }}
      >
        <Story />
      </StoryQueryRouter>
    ),
  ],
} satisfies Meta<typeof WorkspacePickerDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PopulatedWithConflict: Story = {
  args: {
    workspacePath: `${workspaceStoryProjects}/app`,
    occupancyForPath: (path) => (path === workspaceStoryProjects ? 2 : 0),
  },
};

export const FullTwoPane: Story = {};

export const FullSinglePane: Story = {};

export const MainCheckoutOnly: Story = {};

export const LinkedWorktreeSelected: Story = {
  play: async ({ canvasElement }) => {
    const body = storyBody(canvasElement);
    const worktree = await body.findByRole("radio", { name: "Use worktree command-palette" });
    await userEvent.click(worktree);
    await expect(worktree).toBeChecked();
  },
};

export const TypedFilter: Story = {
  play: async ({ canvasElement }) => {
    const body = storyBody(canvasElement);
    const input = await body.findByRole("textbox", { name: "Current folder path" });
    await userEvent.clear(input);
    await userEvent.type(input, "~/projects/ap");
    await expect(input).toHaveValue("~/projects/ap");
    await expect(body.getByRole("button", { name: "api" })).toBeVisible();
    await expect(body.getByRole("button", { name: "app" })).toBeVisible();
    await expect(body.queryByRole("button", { name: "ml experiments" })).not.toBeInTheDocument();
  },
};
