import { FileTokenVault, type VaultNaming } from "../threads/vault.js";

export { MemoryTokenVault, hashToken, type TokenRecord, type TokenVault } from "../threads/vault.js";

const NAMING: VaultNaming = { prefix: "instagram", code: "SOCIAL_INSTAGRAM_TOKEN_STORE_FAILED" };

/** Threads' file vault with Instagram's own file name (`instagram-<accountId>.token.json`) and failure code. */
export class InstagramFileTokenVault extends FileTokenVault {
  constructor(dataDir: string, workspaceRoot?: string) { super(dataDir, workspaceRoot, NAMING); }
}
