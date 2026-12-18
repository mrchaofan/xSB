import { backendTitle } from "./backend-state.js";
import { h } from "./dom.js";
import { confirmDialog, field, openDialog } from "./form.js";
import { t } from "./i18n.js";

/** Only the password field holds the new key. Existing keys stay in main, even while editing. */
export function byokDialog(backend, saved) {
  const { cli, byok, ark } = backend;
  const name = backendTitle(backend);
  const keepKey = byok && !byok.unavailable;
  const input = (props) => h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", ...props });
  const key = input({ type: "password", autocomplete: "new-password", autofocus: true, required: !keepKey,
    placeholder: keepKey ? t("byok.keep") : "" });
  const address = input({ type: "url", value: byok?.baseUrl ?? "",
    placeholder: cli === "codex" ? "https://api.openai.com/v1" : "https://api.anthropic.com" });
  const model = input({ type: "text", value: byok?.model ?? "", placeholder: t("byok.defaultModel") });
  const auth = cli === "claude" && h("select", {},
    h("option", { value: "apiKey" }, "API Key (x-api-key)"),
    h("option", { value: "bearer", selected: byok?.auth === "bearer" }, "Auth Token (Bearer)"));

  const apply = async (remove) => {
    if (remove && !await confirmDialog(t("byok.clear.title", { name }), [
      h("p", {}, t(ark ? "byok.clear.ark" : "byok.clear.default", { name })),
      h("p", { class: "hint" }, t("byok.effect")),
    ], t("byok.clear"))) return false;
    if (!remove && !keepKey && !key.value.trim()) {
      key.focus();
      throw new Error(t("byok.required"));
    }
    const controls = dialog.querySelectorAll("input, select, button");
    for (const control of controls) control.disabled = true;
    try {
      const backends = await xsb.setByok(cli, remove ? null : {
        apiKey: key.value.trim(), baseUrl: address.value.trim(), model: model.value.trim(), ...(auth && { auth: auth.value }),
      });
      saved(backends, t(remove ? "byok.cleared" : "byok.saved"));
    } finally {
      for (const control of controls) control.disabled = false;
    }
  };

  const dialog = openDialog(t("byok.title", { name }), [
    h("p", { class: "hint" }, t("byok.scope"), ark && t("sentence.gap") + t("byok.ark")),
    byok?.unavailable && h("p", { class: "error", role: "alert" }, t("byok.unavailable")),
    auth && field(t("byok.auth"), auth),
    field(cli === "claude" ? t("byok.claudeKey") : "API Key", key, keepKey && t("byok.changeAddress")),
    field(t("byok.address"), address, t(`byok.address.${cli}`)),
    field(t("byok.model"), model),
    h("p", { class: "hint" }, t("byok.effect")),
  ], [
    ...(byok ? [{ label: t("byok.clear"), side: true, run: () => apply(true) }] : []),
    { label: t("common.cancel") },
    { label: t("byok.save"), primary: true, run: () => apply(false) },
  ]);
  dialog.classList.add("byok-dialog");
  dialog.addEventListener("cancel", (event) => { if (key.disabled) event.preventDefault(); });
  dialog.addEventListener("close", () => { key.value = ""; });
}
