import { commonEn } from "./en/common";
import { navigationEn } from "./en/navigation";
import { hostsEn } from "./en/hosts";
import { terminalEn } from "./en/terminal";
import { sftpEn } from "./en/sftp";
import { keychainEn } from "./en/keychain";
import { workspacesEn } from "./en/workspaces";
import { tunnelsEn } from "./en/tunnels";
import { snippetsEn } from "./en/snippets";
import { knownHostsEn } from "./en/knownHosts";
import { vaultEn } from "./en/vault";
import { settingsEn } from "./en/settings";
import { aiEn } from "./en/ai";

export const en = {
  common: commonEn,
  nav: navigationEn,
  hosts: hostsEn,
  terminal: terminalEn,
  sftp: sftpEn,
  keychain: keychainEn,
  workspaces: workspacesEn,
  tunnels: tunnelsEn,
  snippets: snippetsEn,
  knownHosts: knownHostsEn,
  vault: vaultEn,
  settings: settingsEn,
  ai: aiEn,
};

export type TranslationSchema = typeof en;
