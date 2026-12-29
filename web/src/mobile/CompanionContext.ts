// PolyForm Noncommercial 1.0.0. See LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createContext, useContext } from "react";
import type { MobileCompanionProfile } from "@/lib/capabilities";

interface Companion {
  profile: MobileCompanionProfile;
  withdraw: () => void;
  report: (answer?: string) => void;
  hidden: ReadonlySet<string>;
  show: (answer: string) => void;
}

export const CompanionContext = createContext<Companion | null>(null);
export const useCompanion = () => useContext(CompanionContext);
