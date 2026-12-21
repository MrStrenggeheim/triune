// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
// Invoke only in a browser-owned isolated world, bound to the selected top-level document.
// The transport owns consent and document identity. Only fixed result codes leave this function.
function triuneLogin(request) {
  let restore;
  try {
    if (window !== window.top) return "wrong_frame";
    if (
      !window.isSecureContext ||
      location.protocol !== "https:" ||
      location.origin !== request.origin ||
      window.origin !== request.origin ||
      new URL(location.href).username ||
      new URL(location.href).password
    )
      return "wrong_origin";
    if (
      location.href !== request.url ||
      document.visibilityState !== "visible" ||
      document.prerendering
    )
      return "stale";

    // The isolated world's global survives repeated injections into this document.
    const key = Symbol.for("triune.vault.login.attempt");
    if (globalThis[key]) return "stale";
    if (!request.probe) {
      if (
        typeof request.requestId !== "string" ||
        !/^[a-zA-Z0-9_-]{16,128}$/.test(request.requestId) ||
        typeof request.submit !== "boolean" ||
        typeof request.username !== "string" ||
        typeof request.password !== "string" ||
        !request.username.trim() ||
        !request.password
      )
        return "manual";
      globalThis[key] = true;
    }

    const passwords = Array.from(document.querySelectorAll("input")).filter(
      (field) => field.type === "password",
    );
    if (passwords.length !== 1) return "ambiguous";
    const password = passwords[0];
    const form = password.form;
    if (!form || !Node.prototype.contains.call(form, password)) return "ambiguous";
    // A named form control can shadow even action, method and elements on its form.
    const formProperty = (name) =>
      Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, name).get.call(form);
    const controls = Array.from(formProperty("elements"));
    const usernameFields = controls.filter(
      (field) => field instanceof HTMLInputElement && ["email", "text", "tel"].includes(field.type),
    );
    const submits = controls.filter((field) => field.type === "submit");
    if (usernameFields.length !== 1 || submits.length !== 1) return "ambiguous";
    const username = usernameFields[0];
    const button = submits[0];
    if (
      !Node.prototype.contains.call(form, username) ||
      !Node.prototype.contains.call(form, button) ||
      !username.name ||
      !password.name ||
      username.name === password.name ||
      button.name === username.name ||
      button.name === password.name ||
      controls.some(
        (field) =>
          field !== username &&
          field !== password &&
          field !== button &&
          (!["hidden", "checkbox", "button", "fieldset"].includes(field.type) ||
            field.name === username.name ||
            field.name === password.name),
      ) ||
      Array.from(document.querySelectorAll("input")).some(
        (field) => field.form === form && field.type === "image",
      )
    )
      return "ambiguous";

    const visible = (field) => {
      if (
        !field.isConnected ||
        field.matches(":disabled") ||
        field.readOnly ||
        field.closest("[hidden],[inert],[aria-hidden=true],[aria-disabled=true]") ||
        !field.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
          contentVisibilityAuto: true,
        })
      )
        return false;
      const rect = field.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return rect.width >= 8 && rect.height >= 8 && hit && field.contains(hit);
    };
    if (
      ![username, password, button].every(visible) ||
      getComputedStyle(password).webkitTextSecurity === "none" ||
      password.value ||
      (!request.probe && username.value && username.value !== request.username)
    )
      return "unavailable";

    const destination = new URL(formProperty("action"), document.baseURI);
    const safeDestination = () =>
      formProperty("method") === "post" &&
      new URL(formProperty("action"), document.baseURI).href === destination.href &&
      destination.origin === request.origin &&
      destination.protocol === "https:" &&
      !destination.username &&
      !destination.password &&
      ["", "_self"].includes(formProperty("target").toLowerCase()) &&
      !document.querySelector("base[target]") &&
      !["formaction", "formmethod", "formtarget", "formenctype"].some((attribute) =>
        button.hasAttribute(attribute),
      ) &&
      formProperty("enctype") !== "text/plain";
    if (!safeDestination()) return "unsafe_action";

    const identity = (field) =>
      [
        field.name,
        field.id,
        field.autocomplete,
        field.placeholder,
        field.getAttribute("aria-label"),
      ].join(" ");
    const submitLabel = (
      button.innerText ||
      button.value ||
      button.getAttribute("aria-label") ||
      ""
    )
      .trim()
      .toLowerCase()
      .replace(/[-_]+/g, " ");
    const intent = [
      decodeURIComponent(location.pathname),
      decodeURIComponent(destination.pathname),
      destination.searchParams.toString(),
      Element.prototype.getAttribute.call(form, "id"),
      formProperty("name"),
      identity(username),
      identity(password),
      submitLabel,
      Element.prototype.querySelector.call(form, "h1,h2,h3,legend")?.innerText,
    ]
      .join(" ")
      .toLowerCase()
      .replace(/[-_]+/g, " ");
    if (
      /register|sign\s*up|reset|recover|forgot|create\s*(an?\s*)?account|change\s*password|new\s*password|confirm\s*password|registrier|zurücksetz|passwort ändern/.test(
        intent,
      ) ||
      !(
        /^(sign\s*in|log\s*in|anmelden|einloggen)$/.test(submitLabel) ||
        (/^(continue|submit|weiter)$/.test(submitLabel) &&
          /sign\s*in|log\s*in|anmelden|einloggen/.test(intent) &&
          password.autocomplete === "current-password")
      ) ||
      (username.type !== "email" &&
        !/user|email|e-mail|login|identifier|benutzer/i.test(identity(username))) ||
      controls.some((field) =>
        /new-password|one-time-code|webauthn/i.test(field.autocomplete || ""),
      )
    )
      return "not_login";
    if (request.probe) return "ready";
    if (location.href !== request.url || location.origin !== request.origin) return "stale";

    // Write via native setters without synthetic key or input events that may auto-submit.
    const original = username.value;
    restore = () => {
      password.value = "";
      username.value = original;
    };
    username.value = request.username;
    password.value = request.password;
    if (
      username.value !== request.username ||
      password.value !== request.password ||
      !Element.prototype.matches.call(form, ":valid")
    ) {
      restore();
      return "incomplete";
    }
    if (!request.submit) return "filled";
    // Recheck after ordinary site submit handlers and erase the fields after POST construction.
    let blocked = false;
    const verify = (event) => {
      if (event.target !== form) return;
      try {
        if (event.submitter === button && location.href === request.url && safeDestination())
          return;
      } catch {
        // A handler replaced or invalidated the destination.
      }
      event.preventDefault();
      blocked = true;
    };
    window.addEventListener("submit", verify);
    try {
      HTMLFormElement.prototype.requestSubmit.call(form, button);
    } finally {
      window.removeEventListener("submit", verify);
      restore();
    }
    return blocked ? "unsafe_action" : "submit_requested";
  } catch {
    restore?.();
    return "manual";
  }
}

globalThis.triuneLogin = triuneLogin;
