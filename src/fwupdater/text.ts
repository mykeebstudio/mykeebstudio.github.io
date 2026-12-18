/**
 * The words the parts show (errors, mostly), in Japanese by default. An app with its own translations passes its
 * translator to setText: keeb-studio's t, or this module's page's. A text with values is a tagged template
 * literal of t, as in keeb-studio, so the same keys work there.
 */
export type Text = (
  text: string | TemplateStringsArray,
  ...values: unknown[]
) => string;

const plain: Text = (text, ...values) =>
  typeof text === "string"
    ? text
    : text.reduce(
        (s, part, i) => s + part + (i < values.length ? String(values[i]) : ""),
        ""
      );

let current: Text = plain;

export const t: Text = (text, ...values) => current(text, ...values);

export function setText(translate: Text): void {
  current = translate;
}
