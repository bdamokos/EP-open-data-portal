import type {Plugin} from 'vite';
export interface UiMessagePart {
  messages: Record<string, unknown>;
  aliases: Record<string, string>;
}
export interface UiMessageSplit {
  source: Record<string, unknown>;
  aliases: Record<string, string>;
  locales: Record<string, Record<string, unknown>>;
  /** Message IDs each module can ask for, by path relative to the repository. */
  references: Map<string, Set<string>>;
  /** Older IDs no module asks for; they are not shipped. */
  unusedAliases: string[];
  startup: UiMessagePart;
  parts: Map<string, UiMessagePart>;
  modules: Map<string, string[]>;
}
export function splitUiMessages(rootDir: string): UiMessageSplit;
export function splitUiMessagesPlugin(rootDir: string): Plugin;
