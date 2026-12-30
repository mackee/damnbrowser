// linkedom has classes for these elements but creates plain HTMLElements for
// them, so forms could not have methods of their own.
import { parseHTML } from "linkedom";
// @ts-expect-error The package neither exports nor types this module.
import { registerHTMLClass } from "../node_modules/linkedom/esm/shared/register-html-class.js";

export const ELEMENT_CLASSES = {
  form: "HTMLFormElement", label: "HTMLLabelElement", fieldset: "HTMLFieldSetElement", details: "HTMLDetailsElement",
  optgroup: "HTMLOptGroupElement", output: "HTMLOutputElement", area: "HTMLAreaElement",
};

const { window } = parseHTML("") as unknown as { window: Record<string, unknown> };
for (const [tag, name] of Object.entries(ELEMENT_CLASSES)) registerHTMLClass(tag, window[name]);
