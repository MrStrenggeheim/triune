// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
// Expose one explicit switch to both web builds. Other server variables remain private.
export const hostRoutingDefine = {
  "import.meta.env.TRIUNE_HOST_SLICE_KEY_ENABLED": JSON.stringify(
    process.env.TRIUNE_HOST_SLICE_KEY_ENABLED === "1" ? "1" : "0",
  ),
};
