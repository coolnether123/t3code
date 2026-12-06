import { GTProvider } from "gt-react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_LOCALE } from "../src/i18n/locales";

export function renderLocalizedMarkup(node: ReactNode) {
  return renderToStaticMarkup(
    <GTProvider locale={DEFAULT_LOCALE} translations={{}}>
      {node}
    </GTProvider>,
  );
}
