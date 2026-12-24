// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { ReactNode } from "react";
import { MonitorIcon } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Host } from "@/hooks/useHosts";
import { cn } from "@/lib/utils";
import { WorkspaceTabsScroller } from "@/shell/WorkspaceTabsScroller";

export function HostStatusDot({ online }: { online: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full",
        online ? "bg-success" : "border-[1.5px] border-muted-foreground",
      )}
    />
  );
}

/** Machine header for Harnesses. The panel below it belongs to the selected machine only. */
export function MachineTabs({
  machines,
  selected,
  onSelect,
  children,
}: {
  machines: Host[];
  selected?: Host;
  onSelect: (hostId: string) => void;
  children: ReactNode;
}) {
  return (
    <Tabs value={selected?.host_id ?? ""} onValueChange={onSelect} className="min-w-0 gap-4">
      {/* Keep the machine in view while its harnesses and accounts scroll. The negative
          offset cancels PageScroll's top padding, where content would show above the header. */}
      <div className="sticky -top-6 z-10 -mx-1 bg-background px-1 py-2">
        <div className="rounded-xl bg-muted p-1.5">
          <WorkspaceTabsScroller
            activeKey={selected?.host_id}
            contentClassName="min-w-full"
            data-scrollbar="hidden"
          >
            <TabsList
              aria-label="Machine"
              data-testid="machine-tabs"
              className="w-full flex-1 items-stretch gap-1.5 bg-transparent p-0 group-data-horizontal/tabs:h-auto"
            >
              {machines.map((machine) => {
                const online = machine.status === "online";
                return (
                  <TabsTrigger
                    key={machine.host_id}
                    value={machine.host_id}
                    title={machine.name}
                    data-testid={`machine-tab-${machine.host_id}`}
                    className={cn(
                      "h-auto min-w-40 shrink-0 grow basis-auto scroll-mx-8 justify-start gap-3 rounded-lg border-2 px-3 py-2 text-left",
                      // The tooltip replaces the tab's data-state, so style the selection here.
                      machine.host_id === selected?.host_id
                        ? "border-primary bg-background text-foreground shadow-sm dark:text-foreground"
                        : "text-muted-foreground hover:bg-background/60",
                    )}
                  >
                    <MonitorIcon aria-hidden className="size-5" />
                    <span className="flex min-w-0 flex-col">
                      <span className="max-w-60 truncate text-base font-semibold sm:max-w-96">
                        {machine.name}
                      </span>
                      <span className="flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
                        <HostStatusDot online={online} />
                        {online ? "Online" : "Offline"}
                      </span>
                    </span>
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </WorkspaceTabsScroller>
        </div>
      </div>
      {selected ? (
        <TabsContent key={selected.host_id} value={selected.host_id} className="min-w-0">
          {children}
        </TabsContent>
      ) : (
        <p className="text-ui text-muted-foreground" data-testid="harness-no-host">
          This machine is unavailable. Choose another machine above.
        </p>
      )}
    </Tabs>
  );
}
