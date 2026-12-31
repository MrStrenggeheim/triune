// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useState } from "react";
import { useTheme } from "next-themes";
import { isThemeMode } from "@/components/theme/themeMode";
import { useTriuneAnalytics } from "@/lib/analytics";
import { useIsEmbedded } from "@/lib/embedded";
import { isListDensity, useListDensity, writeListDensity } from "@/lib/listDensityPreferences";
import { useNativeAvailable, useNativeSurface, type NativeHandler } from "@/lib/nativeWorkspace";
import { useLocation, useNavigate } from "@/lib/routing";

/** The authenticated workspace owns the lifetime of the Settings toolbar item. */
export function useIOSSettings(): void {
  const available = useNativeAvailable();
  const embedded = useIsEmbedded();
  const { theme, forcedTheme, setTheme } = useTheme();
  const density = useListDensity();
  const { trackValueChange } = useTriuneAnalytics();
  const { pathname, key } = useLocation();
  const navigate = useNavigate();
  const [openScope, setOpenScope] = useState<string | null>(null);

  const eligible = available && !embedded && !/^\/settings(\/|$)/i.test(pathname);
  const scope = eligible ? `settings:${key}` : null;
  const open = scope !== null && openScope === scope;
  // Mode is independent of the selected palette and its custom colors.
  const mode = !forcedTheme && isThemeMode(theme) ? theme : null;

  const handle: NativeHandler = ({ type, value, id, index, detail }) => {
    if (!scope || id !== undefined || index !== undefined || detail !== undefined) return false;
    if (type === "open" && !open && value === undefined) {
      setOpenScope(scope);
      return true;
    }
    if (!open) return false;
    switch (type) {
      case "dismiss":
      case "full":
        if (value !== undefined) return false;
        setOpenScope(null);
        if (type === "full") void navigate("/settings");
        return true;
      case "theme":
        if (!mode || !isThemeMode(value) || value === mode) return false;
        trackValueChange("settings.appearance.theme_mode", "select", value, {
          valueHasNoPii: true,
        });
        setTheme(value);
        return true;
      case "density":
        if (!isListDensity(value) || value === density) return false;
        trackValueChange("settings.appearance.list_density", "select", value, {
          valueHasNoPii: true,
        });
        writeListDensity(value);
        return true;
      default:
        return false;
    }
  };

  const active = useNativeSurface(
    "settings",
    scope,
    scope ? { open, theme: mode, density } : null,
    handle,
  );
  useEffect(() => {
    if (!active || openScope !== scope) setOpenScope(null);
  }, [active, openScope, scope]);
}
