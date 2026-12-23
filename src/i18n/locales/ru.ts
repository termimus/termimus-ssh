import type { TranslationSchema } from "./en";
import { commonRu } from "./ru/common";
import { navigationRu } from "./ru/navigation";
import { hostsRu } from "./ru/hosts";
import { terminalRu } from "./ru/terminal";
import { sftpRu } from "./ru/sftp";
import { keychainRu } from "./ru/keychain";
import { workspacesRu } from "./ru/workspaces";
import { tunnelsRu } from "./ru/tunnels";
import { snippetsRu } from "./ru/snippets";
import { vaultRu } from "./ru/vault";
import { settingsRu } from "./ru/settings";
import { aiRu } from "./ru/ai";

export const ru: TranslationSchema = {
  common: commonRu,
  nav: navigationRu,
  hosts: hostsRu,
  terminal: terminalRu,
  sftp: sftpRu,
  keychain: keychainRu,
  workspaces: workspacesRu,
  tunnels: tunnelsRu,
  snippets: snippetsRu,
  vault: vaultRu,
  settings: settingsRu,
  ai: aiRu,
};
