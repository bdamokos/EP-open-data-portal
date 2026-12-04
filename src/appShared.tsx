import {UiMessage,useUiI18n} from './UiI18nReact';
import {defaultUi} from './uiDefault.mjs';
import {selectLanguageText} from './language.mjs';
import type {Speech} from './explorerTypes';
export const title = (s: Speech, lang: string, ui: import('./uiI18n.mjs').UiFormatter = defaultUi) =>
  selectLanguageText(s.titles,lang,ui.t("app.plenary_contribution"), ui.messageLocale("app.plenary_contribution"));
export const date = (s: string, lang: string) =>
  new Intl.DateTimeFormat(lang, {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Europe/Brussels",
  }).format(new Date((s.length === 10) ? (s + "T12:00:00Z") : s));
export const time = (s: string, lang: string) =>
  new Intl.DateTimeFormat(lang, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Europe/Brussels",
  }).format(new Date(s));
export function ErrorView({ message, retry }: { message: string; retry: () => void }) {
  const ui = useUiI18n();
  return <div className="explorer-notice" role="alert" lang={ui.language}>
      <p>{message}</p>

    </div>;
}
