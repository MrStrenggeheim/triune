// Modified for Triune.
// The shell routes window.open on the file:// page to the user's browser.

import GithubMono from "@lobehub/icons/es/Github/components/Mono";
import { MessagesSquare } from "lucide-react";
import { Button } from "@/components/ui/button";

const LINKS = [
  {
    label: "GitHub",
    icon: <GithubMono size={16} aria-hidden />,
    href: "https://github.com/MrStrenggeheim/triune",
  },
  {
    label: "Community",
    icon: <MessagesSquare size={16} aria-hidden />,
    href: "https://github.com/MrStrenggeheim/triune/issues",
  },
];

export function LandingFooter() {
  return (
    <footer className="flex min-h-12 flex-wrap content-end items-center justify-center gap-1 text-center text-muted-foreground">
      {LINKS.map((link) => (
        <Button
          key={link.href}
          variant="ghost"
          size="sm"
          onClick={() => window.open(link.href, "_blank", "noopener")}
        >
          {link.icon}
          {link.label}
        </Button>
      ))}
      <span aria-hidden className="hidden sm:inline">
        •
      </span>
      <span className="px-2 text-base">Maintained by the Triune community</span>
    </footer>
  );
}
