import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface EncryptedBlob {
  keyVersion: string;
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
}

/**
 * AES-256-GCM envelope vault for official platform credentials (e.g. WeChat
 * AppSecret, Weibo API tokens). Master key MUST be an independent 32-byte key
 * supplied via CRABPUBLISH_SECRETS_MASTER_KEY; plaintext is never persisted,
 * logged, or echoed back to MCP/UI callers.
 */
export class SecretsVault {
  readonly #key: Buffer;
  readonly #keyVersion: string;

  constructor(masterKeyRaw: string, keyVersion = "v1") {
    const trimmed = masterKeyRaw.trim();
    let buf: Buffer;
    if (/^[0-9a-f]{64}$/iu.test(trimmed)) {
      buf = Buffer.from(trimmed, "hex");
    } else {
      buf = Buffer.from(trimmed, "base64");
    }
    if (buf.length !== 32) {
      throw new Error(
        "CRABPUBLISH_SECRETS_MASTER_KEY must decode to exactly 32 bytes (64 hex chars or 32-byte base64)",
      );
    }
    this.#key = buf;
    this.#keyVersion = keyVersion;
  }

  encryptJson(payload: Record<string, unknown>, aad: string): EncryptedBlob {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      keyVersion: this.#keyVersion,
      ciphertextB64: encrypted.toString("base64"),
      ivB64: iv.toString("base64"),
      authTagB64: authTag.toString("base64"),
    };
  }

  decryptJson<T extends Record<string, unknown>>(blob: EncryptedBlob, aad: string): T {
    const iv = Buffer.from(blob.ivB64, "base64");
    const ciphertext = Buffer.from(blob.ciphertextB64, "base64");
    const authTag = Buffer.from(blob.authTagB64, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString("utf8")) as T;
  }
}
